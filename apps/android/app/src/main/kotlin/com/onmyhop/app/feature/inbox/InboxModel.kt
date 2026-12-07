package com.onmyhop.app.feature.inbox

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.onmyhop.app.auth.Session
import com.onmyhop.app.core.ApiError
import com.onmyhop.app.core.Clip
import com.onmyhop.app.core.ClipPage
import com.onmyhop.app.core.ClipUrl
import com.onmyhop.app.core.Hop
import com.onmyhop.app.core.HopsReply
import com.onmyhop.app.core.Empty
import com.onmyhop.app.core.Ok
import com.onmyhop.app.core.PlanStatus
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.isActive
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import java.io.IOException

/**
 * The athlete's events and the clips in each, loaded a page at a time, their
 * Highlights, and their plan, for the nudges. One for the signed-in app: the
 * inbox, an event's grid, Highlights and the viewer all read the same lists.
 */
class InboxModel(private val session: Session) : ViewModel() {
    sealed interface Phase {
        data object Loading : Phase
        data object Loaded : Phase

        /** The server's words, or null when it couldn't be reached. */
        data class Failed(val message: String?) : Phase
    }

    /** The clips loaded so far for one event, or for Highlights. */
    data class ClipList(
        val items: List<Clip> = emptyList(),
        val nextCursor: String? = null,
        val loadedOnce: Boolean = false,
        val isLoading: Boolean = false,
        val failed: Boolean = false,
    ) {
        val hasMore: Boolean get() = !loadedOnce || nextCursor != null
    }

    /** What came of keeping clips in Highlights, or taking them out. */
    sealed interface HighlightsChange {
        /** Done: how many clips went in, or came out. */
        data class Changed(val clips: Int) : HighlightsChange

        /**
         * Highlights are Hop+'s. [ended]: the athlete still has some from when
         * they had it, which can't be changed now.
         */
        data class NeedsPlus(val ended: Boolean) : HighlightsChange

        /** Nothing to change, or another change is still under way. */
        data object Skipped : HighlightsChange
    }

    var hops: List<Hop> by mutableStateOf(emptyList())
        private set
    var phase: Phase by mutableStateOf(Phase.Loading)
        private set
    var isRefreshing by mutableStateOf(false)
        private set
    var plan: PlanStatus? by mutableStateOf(null)
        private set

    /** Highlights' newest few clips, for its card in the inbox. */
    var highlightsCover: List<Clip> by mutableStateOf(emptyList())
        private set

    /** Clips are going into Highlights, or out of them: one change at a time. */
    var isChangingHighlights by mutableStateOf(false)
        private set

    /** Each event's clips, by event id, and Highlights' under [HIGHLIGHTS]. */
    val clips = mutableStateMapOf<String, ClipList>()

    /** Bumped each time a list starts over, so an older page can't land on the new one. */
    private val generations = mutableMapOf<String, Int>()

    /** The event the athlete's link uploads to, which comes first. */
    private var activeHopId: String? = null

    /** The refresh under way. A newer one replaces it, so an older reply can't land last. */
    private var refreshing: Job? = null

    /**
     * Clips known to be gone (deleted, or a blocked sender's): kept out of any
     * page that arrives later, including one requested before they went.
     */
    private val dropped = mutableSetOf<String>()

    /**
     * The athlete's keeps and removals, by clip, and when the server
     * confirmed each (null until it has). A page read before that can't undo
     * them: see [withKeeping].
     */
    private val keepings = mutableMapOf<String, Keeping>()

    /** [kept] as asked for, or as confirmed; [before], what was shown until then. */
    private class Keeping(val kept: Boolean, val before: Boolean, val confirmedAt: Long?)

    /** Counts confirmed changes to Highlights, so each read knows which came before it. */
    private var confirmations = 0L

    val totalClips: Int get() = hops.sumOf { it.fileCount }

    /** The inbox shows Highlights with Hop+, or once it's ended while there are still some. */
    val showsHighlights: Boolean get() = plan?.let { it.isPlus || it.highlightClips > 0 } == true

    /** Highlights can be changed with Hop+ only. Once it ends, they're there to watch, save and delete. */
    val canChangeHighlights: Boolean get() = plan?.isPlus == true

    fun hop(id: String): Hop? = hops.firstOrNull { it.id == id }
    fun clips(listId: String): ClipList = clips[listId] ?: ClipList()

    /**
     * Reloads the events, the first page of every event with clips (and of
     * Highlights, once open), and the plan.
     */
    fun refresh(activeHopId: String? = this.activeHopId, pulled: Boolean = false) {
        this.activeHopId = activeHopId
        if (pulled) isRefreshing = true
        if (hops.isEmpty()) phase = Phase.Loading
        val token = session.token
        refreshing?.cancel()
        refreshing = viewModelScope.launch {
            try {
                coroutineScope {
                    val planLoad = async {
                        loadPlan()
                        // Its card is there only with Hop+, or with Highlights left from it.
                        if (showsHighlights) loadHighlightsCover()
                    }
                    val reply = session.api.get<HopsReply>("api/me/hops")
                    if (session.token != token) return@coroutineScope
                    // The event the link uploads to comes first, then newest first.
                    hops = reply.hops.sortedWith(
                        compareByDescending<Hop> { it.id == activeHopId }.thenByDescending { it.createdAt },
                    )
                    phase = Phase.Loaded
                    clips.keys.retainAll(hops.map { it.id }.toSet() + HIGHLIGHTS)
                    val lists = hops.filter { clips[it.id]?.loadedOnce == true || it.fileCount > 0 }.map { it.id } +
                        listOfNotNull(HIGHLIGHTS.takeIf { clips[it]?.loadedOnce == true })
                    lists.map { async { load(it, cursor = null, replacing = true) } }.awaitAll()
                    planLoad.await()
                }
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                if (hops.isEmpty()) phase = Phase.Failed((error as? ApiError)?.serverMessage)
            } finally {
                // A refresh that a newer one replaced leaves the spinner to it.
                if (currentCoroutineContext().isActive) isRefreshing = false
            }
        }
    }

    /** The next page of an event's clips, or of Highlights, if there is one. */
    fun loadMore(listId: String) {
        val list = clips(listId)
        if (!list.hasMore || list.isLoading) return
        viewModelScope.launch { load(listId, list.nextCursor, replacing = false) }
    }

    /** The next page once [clipId] is among the last few loaded, so swiping on never runs out. */
    fun loadMoreNear(listId: String, clipId: String) {
        val items = clips(listId).items
        val index = items.indexOfFirst { it.id == clipId }
        if (index >= 0 && index >= items.size - 3) loadMore(listId)
    }

    private fun generation(listId: String): Int = generations[listId] ?: 0

    private suspend fun load(listId: String, cursor: String?, replacing: Boolean) {
        if (replacing) generations[listId] = generation(listId) + 1
        val generation = generation(listId)
        val readAt = confirmations
        // A refresh comes with every push and Event mode count. It reloads as
        // far as the list had got, so a clip open in the viewer, or further
        // down the grid, stays, while one deleted elsewhere (or expired) goes,
        // and no clip is skipped however many arrived meanwhile.
        val reachBack = if (replacing) clips(listId).items.lastOrNull() else null
        clips[listId] = clips(listId).copy(isLoading = true)
        try {
            var page = page(listId, cursor)
            val pages = mutableListOf(page)
            // As many pages as had been loaded: no more than the athlete scrolled through.
            while (reachBack != null && page.files.lastOrNull()?.isNewerThan(reachBack) == true) {
                val next = page.nextCursor ?: break
                if (generation(listId) != generation) return
                page = page(listId, next)
                // A cursor that doesn't move on would never get there.
                if (page.nextCursor == next) break
                pages += page
            }
            if (generation(listId) != generation) return
            // Pages can overlap if clips arrived while they loaded.
            val fresh = pages.flatMap { it.files }.distinctBy { it.id }
                .filter { it.id !in dropped }
                .map { it.withKeeping(readAt) }
                // Taken out of Highlights since the page was read.
                .filter { listId != HIGHLIGHTS || it.kept }
            clips[listId] = if (replacing) {
                ClipList(items = fresh, nextCursor = page.nextCursor, loadedOnce = true)
            } else {
                val known = clips(listId).items
                val knownIds = known.mapTo(HashSet()) { it.id }
                // A page can overlap the last if clips arrived meanwhile.
                ClipList(items = known + fresh.filter { it.id !in knownIds }, nextCursor = page.nextCursor, loadedOnce = true)
            }
        } catch (error: CancellationException) {
            // A newer refresh replaced this one: no longer loading, unless a newer load already is.
            if (generation(listId) == generation) clips[listId] = clips(listId).copy(isLoading = false)
            throw error
        } catch (_: Exception) {
            if (generation(listId) != generation) return
            clips[listId] = clips(listId).copy(isLoading = false, failed = true)
        }
    }

    private suspend fun page(listId: String, cursor: String?): ClipPage =
        if (listId == HIGHLIGHTS) {
            session.api.get("api/me/highlights", buildMap { cursor?.let { put("cursor", it) } })
        } else {
            session.api.get("api/me/files", buildMap {
                put("hopId", listId)
                cursor?.let { put("cursor", it) }
            })
        }

    /** Pages run newest first: by when the clip arrived, then by id, as the API sorts them. */
    private fun Clip.isNewerThan(other: Clip): Boolean =
        createdAt > other.createdAt || (createdAt == other.createdAt && id > other.id)

    /**
     * The clip as the athlete last kept it, or took it out of Highlights,
     * unless the server confirmed that before [readAt]: then whatever it
     * says is newer, from another phone or the website, say.
     */
    private fun Clip.withKeeping(readAt: Long): Clip {
        val keeping = keepings[id] ?: return this
        val confirmedAt = keeping.confirmedAt
        return if (confirmedAt == null || confirmedAt > readAt) copy(kept = keeping.kept) else this
    }

    /** Covers requests in the order they were made, and the newest one shown. */
    private var coverAsked = 0
    private var coverShown = 0

    private suspend fun loadHighlightsCover() {
        val asked = ++coverAsked
        val readAt = confirmations
        val page = try {
            session.api.get<ClipPage>("api/me/highlights", mapOf("limit" to "$COVER_CLIPS"))
        } catch (error: CancellationException) {
            throw error
        } catch (_: Exception) {
            return
        }
        if (asked < coverShown) return
        coverShown = asked
        highlightsCover = page.files.filter { it.id !in dropped }.map { it.withKeeping(readAt) }.filter { it.kept }
    }

    /** Reloads the plan alone, as when the account opens. */
    fun refreshPlan() {
        viewModelScope.launch { loadPlan() }
    }

    /** Plan requests in the order they were made, and the newest one shown. */
    private var planAsked = 0
    private var planShown = 0

    private suspend fun loadPlan() {
        val asked = ++planAsked
        val status = try {
            session.api.get<PlanStatus>("api/me/plan")
        } catch (error: CancellationException) {
            throw error
        } catch (_: Exception) {
            return
        }
        // Stale: asked before the reading shown (storage moves with every delete), or
        // read before a subscription change the one shown already reflects.
        if (asked < planShown || status.revision < (plan?.revision ?: Long.MIN_VALUE)) return
        plan = status
        planShown = asked
    }

    /**
     * Keeps clips in Highlights, or takes them out, 100 to a request. The
     * clips show the change at once, and go back if it fails. Highlights are
     * Hop+'s: without it, nothing is sent.
     */
    suspend fun changeHighlights(chosen: List<Clip>, keep: Boolean): HighlightsChange {
        if (chosen.isEmpty() || isChangingHighlights) return HighlightsChange.Skipped
        plan?.let { if (!it.isPlus) return HighlightsChange.NeedsPlus(ended = it.highlightClips > 0) }
        isChangingHighlights = true
        return owned {
            val ids = chosen.map { it.id }.distinct()
            val shown = chosen.associate { it.id to it.kept }
            // Taken out, they leave Highlights' list and cover at once: as they
            // were there, to put back if that fails.
            val listed = clips(HIGHLIGHTS).items.filter { it.id in shown }
            val covered = highlightsCover.filter { it.id in shown }
            ids.forEach { keepings[it] = Keeping(kept = keep, before = shown[it] == true, confirmedAt = null) }
            showKept(ids.associateWith { keep })
            var answered = 0
            var changed = 0
            try {
                for (batch in ids.chunked(MAX_HIGHLIGHTS_PER_REQUEST)) {
                    val reply = session.api.post<HighlightIds, HighlightIds>(
                        "api/me/highlights/${if (keep) "add" else "remove"}",
                        HighlightIds(batch),
                    )
                    // What the server says now. It leaves out clips it didn't keep
                    // (not the athlete's, say), and clips that weren't kept to take out.
                    val confirmedAt = ++confirmations
                    val answer = reply.ids.toSet()
                    val now = batch.associateWith { keep && it in answer }
                    now.forEach { (id, kept) -> keepings[id] = Keeping(kept, before = kept, confirmedAt = confirmedAt) }
                    showKept(now)
                    answered += batch.size
                    changed += batch.count { it in answer }
                }
                HighlightsChange.Changed(changed)
            } catch (error: Exception) {
                // Back to what was shown, for the clips the server didn't answer for.
                val back = ids.drop(answered).associateWith { keepings.remove(it)?.before == true }
                showKept(back)
                // Without waiting for the reload below, which can fail too (offline, say).
                putBack(back.filterValues { it }.keys, listed, covered)
                if (error !is ApiError || error.code != "hop_plus_required") throw error
                // Hop+ ended since the plan was read.
                loadPlan()
                HighlightsChange.NeedsPlus(ended = (plan?.highlightClips ?: 0) > 0)
            } finally {
                isChangingHighlights = false
                // Highlights' list, cover and count move with the change, and a
                // clip taken out comes back to the list if that failed.
                viewModelScope.launch {
                    if (clips(HIGHLIGHTS).loadedOnce) launch { load(HIGHLIGHTS, cursor = null, replacing = true) }
                    launch { loadHighlightsCover() }
                    loadPlan()
                }
            }
        }
    }

    /** Shows clips kept or not, wherever they're listed: taken out, they leave Highlights' list and cover. */
    private fun showKept(kept: Map<String, Boolean>) {
        if (kept.isEmpty()) return
        for ((listId, list) in clips.toMap()) {
            if (list.items.none { it.id in kept }) continue
            val items = list.items.map { clip -> kept[clip.id]?.let { clip.copy(kept = it) } ?: clip }
            clips[listId] = list.copy(items = if (listId == HIGHLIGHTS) items.filter { it.kept } else items)
        }
        if (highlightsCover.any { kept[it.id] == false }) highlightsCover = highlightsCover.filter { kept[it.id] != false }
    }

    /**
     * Puts clips still kept back in Highlights' list and cover, as they were
     * there ([listed], [covered]), when taking them out failed. [showKept]
     * only changes clips still listed, so it can't. Deleted ones stay out.
     */
    private fun putBack(ids: Set<String>, listed: List<Clip>, covered: List<Clip>) {
        val back = ids - dropped
        if (back.isEmpty()) return
        clips[HIGHLIGHTS]?.let { list -> clips[HIGHLIGHTS] = list.copy(items = list.items.plusMissing(listed.filter { it.id in back })) }
        highlightsCover = highlightsCover.plusMissing(covered.filter { it.id in back }).take(COVER_CLIPS)
    }

    /** These clips, and those of [more] not among them, in the API's order. */
    private fun List<Clip>.plusMissing(more: List<Clip>): List<Clip> {
        val here = mapTo(HashSet()) { it.id }
        val missing = more.filter { it.id !in here }
        return if (missing.isEmpty()) this else (this + missing).sortedWith(NEWEST_FIRST)
    }

    @Serializable
    private class HighlightIds(val ids: List<String>)

    /** Deletes a clip for good, and takes it out of its event's list and totals. */
    suspend fun delete(clip: Clip) = delete(listOf(clip))

    /**
     * Deletes clips for good, one after another, taking each out of every
     * list and its event's totals as it goes. Stops at the first that fails.
     */
    suspend fun delete(chosen: List<Clip>) = owned {
        try {
            for (clip in chosen) {
                session.api.delete("api/me/files/${clip.id}")
                drop(mapOf(clip.id to clip))
            }
        } finally {
            // A refresh under way may have read the totals from before: it starts
            // over. Otherwise the plan alone (storage, clips about to leave,
            // Highlights' count) moves, and Highlights' cover if one was kept.
            if (refreshing?.isActive == true) {
                refresh()
            } else {
                loadPlan()
                if (chosen.any { it.kept }) loadHighlightsCover()
            }
        }
    }

    /** Reports a clip to Hop's team. */
    suspend fun report(clip: Clip, reason: ReportReason, note: String?) = owned {
        session.api.post<ReportRequest, Ok>("api/me/files/${clip.id}/report", ReportRequest(reason.id, note?.trim()?.ifEmpty { null }))
    }

    /**
     * Blocks whoever sent a clip: their clips leave the inbox and Highlights
     * (dropped here at once, then a fresh reload), and they can't send more.
     * Returns the ids of the clips that went.
     */
    suspend fun block(clip: Clip): Set<String> = owned {
        val reply = session.api.post<Empty, BlockReply>("api/me/files/${clip.id}/block", Empty)
        val known = clips.values.flatMap { it.items }.associateBy { it.id }
        drop(reply.removedIds.associateWith { known[it] } + (clip.id to clip))
        refresh()
        reply.removedIds.toSet() + clip.id
    }

    /**
     * Runs a change in the inbox's own scope: once it's asked for, leaving the
     * screen that asked (which cancels the wait) can't stop the request or
     * the lists catching up with it.
     */
    private suspend fun <T> owned(change: suspend () -> T): T = viewModelScope.async { change() }.await()

    /**
     * Takes clips that are gone out of every list (events', Highlights' and
     * its cover) and their events' totals, without waiting for a reload.
     * Clips this hasn't loaded only stay out of later pages.
     */
    private fun drop(gone: Map<String, Clip?>) {
        dropped += gone.keys
        for ((listId, list) in clips.toMap()) {
            if (list.items.none { it.id in gone }) continue
            clips[listId] = list.copy(items = list.items.filterNot { it.id in gone })
        }
        if (highlightsCover.any { it.id in gone }) highlightsCover = highlightsCover.filterNot { it.id in gone }
        val byHop = gone.values.filterNotNull().groupBy { it.hopId }
        hops = hops.map { hop ->
            val removed = byHop[hop.id] ?: return@map hop
            hop.copy(
                fileCount = (hop.fileCount - removed.size).coerceAtLeast(0),
                totalBytes = (hop.totalBytes - removed.sumOf { it.size }).coerceAtLeast(0),
            )
        }
    }

    @Serializable
    private class ReportRequest(val reason: String, val note: String? = null)

    @Serializable
    private class BlockReply(val removedIds: List<String> = emptyList())

    /** A short-lived link to a clip, for playing (or, with [download], saving) it. */
    suspend fun url(clip: Clip, download: Boolean = false): String {
        val query = if (download) mapOf("download" to "1") else emptyMap()
        val reply = session.api.get<ClipUrl>("api/me/files/${clip.id}/url", query)
        // Local development serves files through the API itself, by a relative path.
        return session.api.resolve(reply.url)?.toString() ?: throw IOException("bad clip link")
    }

    companion object {
        /** Highlights' list among the events' ones: no event's id looks like it. */
        const val HIGHLIGHTS = "highlights"

        /** How many clips one request can keep or take out (MAX_HIGHLIGHTS_PER_REQUEST in packages/shared). */
        const val MAX_HIGHLIGHTS_PER_REQUEST = 100

        /** Highlights' card shows its newest few clips, as an event's does. */
        private const val COVER_CLIPS = 3

        /** As the API lists clips, Highlights' too: by when they arrived, then by id. */
        private val NEWEST_FIRST = compareByDescending<Clip> { it.createdAt }.thenByDescending { it.id }
    }
}
