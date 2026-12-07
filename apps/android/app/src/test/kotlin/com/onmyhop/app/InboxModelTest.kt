package com.onmyhop.app

import com.onmyhop.app.auth.Session
import com.onmyhop.app.feature.inbox.InboxModel
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import okhttp3.OkHttpClient
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

@OptIn(ExperimentalCoroutinesApi::class)
class InboxModelTest {
    private val server = MockWebServer()

    /** Replies by path, so requests made side by side get the right one. */
    private val replies = mutableMapOf<String, String>()

    /** Replies by path for the first request only, and how long to hold them back. */
    private val firstReplies = mutableMapOf<String, Pair<String, Long>>()

    /** Replies by path held back until the test lets them go. */
    private val holds = ConcurrentHashMap<String, CountDownLatch>()

    /** Failures by path: a status and its body. */
    private val errors = ConcurrentHashMap<String, Pair<Int, String>>()

    /** Paths that answer with the ids they were sent, as keeping every clip asked for does. */
    private val echoes = ConcurrentHashMap.newKeySet<String>()

    @Before
    fun start() {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val key = request.url.encodedPath + (request.url.encodedQuery?.let { "?$it" } ?: "")
                val sent = request.body?.utf8() ?: ""
                recorded += request.url.encodedPath to sent
                // What the server says is settled as the request arrives; a hold only delays the answer.
                val error = errors[key]
                val first = firstReplies.remove(key)
                val body = first?.first
                    ?: if (key in echoes) """{"ids":${sent.substringAfter(":").substringBeforeLast("}")}}""" else null
                    ?: replies[key] ?: replies[request.url.encodedPath]
                holds[key]?.await(5, TimeUnit.SECONDS)
                first?.let { Thread.sleep(it.second) }
                if (error != null) return MockResponse.Builder().code(error.first).setHeader("Content-Type", "application/json").body(error.second).build()
                if (body == null) return MockResponse.Builder().code(404).body("""{"error":"not_found"}""").build()
                return MockResponse.Builder().setHeader("Content-Type", "application/json").body(body).build()
            }
        }
        server.start()
    }

    @After
    fun stop() {
        server.close()
        Dispatchers.resetMain()
    }

    private fun model(): InboxModel {
        val store = MemoryTokenStore().apply { token = "hs_abc" }
        val session = Session(store, server.url("/"), OkHttpClient(), CoroutineScope(Dispatchers.Unconfined), allowsCustomScheme = true)
        return InboxModel(session)
    }

    private fun hop(id: String, createdAt: Long, files: Int) =
        """{"id":"$id","slug":"$id","title":"Event $id","status":"open","createdAt":$createdAt,"fileCount":$files,"totalBytes":${files * 1000}}"""

    private fun clip(id: String, hopId: String, createdAt: Long, kept: Boolean? = null) =
        """{"id":"$id","hopId":"$hopId","name":"$id.mp4","mime":"video/mp4","size":1000,"hasThumbnail":true,"contributorName":"Mia","contributorVerified":false,"note":null,"createdAt":$createdAt${kept?.let { ",\"kept\":$it" } ?: ""}}"""

    private val plusPlan = """{"plan":"plus","storage":{"usedBytes":1,"limitBytes":10},"revision":1,"highlights":{"clips":1,"graceDays":15}}"""

    /** The ids each request to [path] asked for, in order. */
    private fun askedIds(path: String): List<List<String>> = recorded.filter { it.first == path }.map { (_, body) ->
        Regex(""""([^"]+)"""").findAll(body.substringAfter("[")).map { it.groupValues[1] }.toList()
    }

    /** Every request's path and body, as they arrived. */
    private val recorded = java.util.concurrent.CopyOnWriteArrayList<Pair<String, String>>()

    /** The event the link uploads to comes first, then the newest. */
    @Test
    fun putsTheLiveEventFirstThenNewest() {
        replies["/api/me/hops"] = """{"hops":[${hop("old", 1, 0)},${hop("new", 3, 0)},${hop("live", 2, 0)}]}"""
        replies["/api/me/plan"] = """{"plan":"free","storage":{"usedBytes":1,"limitBytes":10},"revision":1}"""
        val model = model()
        model.refresh(activeHopId = "live")
        waitFor { model.phase == InboxModel.Phase.Loaded }
        assertEquals(listOf("live", "new", "old"), model.hops.map { it.id })
    }

    /** Covers load with the events; more pages follow on, without repeating clips that overlap. */
    @Test
    fun pagesThroughAnEventsClips() {
        replies["/api/me/hops"] = """{"hops":[${hop("h", 1, 3)}]}"""
        replies["/api/me/plan"] = """{"plan":"free","storage":{"usedBytes":1,"limitBytes":10},"revision":1}"""
        replies["/api/me/files?hopId=h"] = """{"files":[${clip("c3", "h", 3)},${clip("c2", "h", 2)}],"nextCursor":"2:c2"}"""
        // A clip arrived meanwhile, so the next page starts with one already shown.
        replies["/api/me/files?hopId=h&cursor=2%3Ac2"] = """{"files":[${clip("c2", "h", 2)},${clip("c1", "h", 1)}],"nextCursor":null}"""
        val model = model()
        model.refresh()
        waitFor { model.clips("h").loadedOnce }
        assertEquals(listOf("c3", "c2"), model.clips("h").items.map { it.id })
        assertTrue(model.clips("h").hasMore)

        model.loadMoreNear("h", "c2")
        waitFor { model.clips("h").items.size == 3 }
        assertEquals(listOf("c3", "c2", "c1"), model.clips("h").items.map { it.id })
        assertFalse(model.clips("h").hasMore)
    }

    /**
     * A refresh (each push and Event mode count brings one) reloads as far as
     * the list had got: the clips further down stay, one deleted elsewhere goes.
     */
    @Test
    fun refreshingKeepsClipsFurtherDown() {
        replies["/api/me/hops"] = """{"hops":[${hop("h", 1, 3)}]}"""
        replies["/api/me/plan"] = """{"plan":"free","storage":{"usedBytes":1,"limitBytes":10},"revision":1}"""
        replies["/api/me/files?hopId=h"] = """{"files":[${clip("c3", "h", 3)},${clip("c2", "h", 2)}],"nextCursor":"2:c2"}"""
        replies["/api/me/files?hopId=h&cursor=2%3Ac2"] = """{"files":[${clip("c1", "h", 1)}],"nextCursor":"1:c1"}"""
        val model = model()
        model.refresh()
        waitFor { model.clips("h").loadedOnce }
        model.loadMore("h")
        waitFor { model.clips("h").items.size == 3 }

        // Two clips arrive, more than a page, and c2 is deleted on another phone.
        replies["/api/me/hops"] = """{"hops":[${hop("h", 1, 4)}]}"""
        replies["/api/me/files?hopId=h"] = """{"files":[${clip("c5", "h", 5)},${clip("c4", "h", 4)}],"nextCursor":"4:c4"}"""
        replies["/api/me/files?hopId=h&cursor=4%3Ac4"] = """{"files":[${clip("c3", "h", 3)},${clip("c1", "h", 1)}],"nextCursor":"1:c1"}"""
        model.refresh()
        waitFor { model.clips("h").items.firstOrNull()?.id == "c5" }
        assertEquals(listOf("c5", "c4", "c3", "c1"), model.clips("h").items.map { it.id })
        // More pages carry on from where the list had got to.
        assertEquals("1:c1", model.clips("h").nextCursor)
    }

    /** Events with nothing in them aren't asked for clips; the plan comes with the events. */
    @Test
    fun skipsEmptyEventsAndLoadsThePlan() {
        replies["/api/me/hops"] = """{"hops":[${hop("empty", 1, 0)}]}"""
        replies["/api/me/plan"] = """{"plan":"free","storage":{"usedBytes":9,"limitBytes":10},"expiring":{"clips":2,"on":"2026-12-01","at":1},"revision":4}"""
        val model = model()
        model.refresh()
        waitFor { model.plan != null }
        assertFalse(model.clips("empty").loadedOnce)
        assertTrue(model.plan!!.isNearlyFull)
        assertEquals(2, model.plan!!.expiring?.clips)
        assertEquals(0, server.requestCount - 2)
    }

    /** An event the refresh skipped (empty when listed) still loads when it's opened. */
    @Test
    fun opensAnEventTheRefreshSkipped() {
        replies["/api/me/hops"] = """{"hops":[${hop("h", 1, 0)}]}"""
        replies["/api/me/plan"] = """{"plan":"free","storage":{"usedBytes":1,"limitBytes":10},"revision":1}"""
        // A clip arrived after the list was loaded.
        replies["/api/me/files?hopId=h"] = """{"files":[${clip("c1", "h", 1)}],"nextCursor":null}"""
        val model = model()
        model.refresh()
        waitFor { model.phase == InboxModel.Phase.Loaded }
        model.loadMore("h")
        waitFor { model.clips("h").loadedOnce }
        assertEquals(listOf("c1"), model.clips("h").items.map { it.id })
        assertFalse(model.clips("h").isLoading)
    }

    /** A refresh that started earlier but answers last doesn't replace the newer one's events. */
    @Test
    fun aNewerRefreshWins() {
        firstReplies["/api/me/hops"] = """{"hops":[${hop("old", 1, 0)}]}""" to 400L
        replies["/api/me/hops"] = """{"hops":[${hop("old", 1, 0)},${hop("live", 2, 0)}]}"""
        replies["/api/me/plan"] = """{"plan":"free","storage":{"usedBytes":1,"limitBytes":10},"revision":1}"""
        val model = model()
        model.refresh(activeHopId = null)
        Thread.sleep(50)
        model.refresh(activeHopId = "live")
        waitFor { model.phase == InboxModel.Phase.Loaded }
        Thread.sleep(600)
        assertEquals(listOf("live", "old"), model.hops.map { it.id })
        assertFalse(model.isRefreshing)
    }

    /** Clip loads a newer refresh cancelled don't leave their event loading, even if that refresh fails. */
    @Test
    fun cancelledLoadsDontStayLoading() {
        replies["/api/me/hops"] = """{"hops":[${hop("h", 1, 1)}]}"""
        replies["/api/me/plan"] = """{"plan":"free","storage":{"usedBytes":1,"limitBytes":10},"revision":1}"""
        firstReplies["/api/me/files?hopId=h"] = """{"files":[${clip("c1", "h", 1)}],"nextCursor":null}""" to 500L
        val model = model()
        model.refresh()
        waitFor { model.clips("h").isLoading }
        // Offline now: the next refresh fails before it loads any clips.
        replies.remove("/api/me/hops")
        model.refresh()
        waitFor { !model.isRefreshing && !model.clips("h").isLoading }
        assertFalse(model.clips("h").isLoading)
    }

    /**
     * Blocking a sender takes their clips out of every list and count at
     * once, and keeps them out of pages that arrive later.
     */
    @Test
    fun blockingDropsTheSendersClips() {
        replies["/api/me/hops"] = """{"hops":[${hop("h", 1, 3)}]}"""
        replies["/api/me/plan"] = """{"plan":"free","storage":{"usedBytes":1,"limitBytes":10},"revision":1}"""
        replies["/api/me/files?hopId=h"] = """{"files":[${clip("c3", "h", 3)},${clip("c2", "h", 2)},${clip("c1", "h", 1)}],"nextCursor":null}"""
        replies["/api/me/files/c2/block"] = """{"ok":true,"removed":2,"removedIds":["c2","c1"]}"""
        val model = model()
        model.refresh()
        waitFor { model.clips("h").loadedOnce }
        // The reload after the block (whose reply here still counts three) waits until the totals are checked.
        val reload = CountDownLatch(1)
        holds["/api/me/hops"] = reload
        val blocked = kotlinx.coroutines.runBlocking { model.block(model.clips("h").items[1]) }
        assertEquals(setOf("c2", "c1"), blocked)
        assertEquals(listOf("c3"), model.clips("h").items.map { it.id })
        assertEquals(1, model.hop("h")?.fileCount)
        assertEquals(1000L, model.hop("h")?.totalBytes)
        reload.countDown()

        // A reload that still lists them (it raced the block) leaves them out.
        model.refresh()
        Thread.sleep(300)
        waitFor { !model.clips("h").isLoading }
        assertEquals(listOf("c3"), model.clips("h").items.map { it.id })
    }

    /** Deleting takes the clip out of its event's list and totals. */
    @Test
    fun deletingUpdatesTheEvent() {
        replies["/api/me/hops"] = """{"hops":[${hop("h", 1, 2)}]}"""
        replies["/api/me/plan"] = """{"plan":"free","storage":{"usedBytes":1,"limitBytes":10},"revision":1}"""
        replies["/api/me/files?hopId=h"] = """{"files":[${clip("c2", "h", 2)},${clip("c1", "h", 1)}],"nextCursor":null}"""
        replies["/api/me/files/c2"] = """{"ok":true}"""
        val model = model()
        model.refresh()
        waitFor { model.clips("h").loadedOnce }
        // Storage went down with it.
        replies["/api/me/plan"] = """{"plan":"free","storage":{"usedBytes":0,"limitBytes":10},"revision":1}"""
        // A reload, if the first refresh is still under way, waits until the totals are checked.
        val reload = CountDownLatch(1)
        holds["/api/me/hops"] = reload
        kotlinx.coroutines.runBlocking { model.delete(model.clips("h").items[0]) }
        assertEquals(listOf("c1"), model.clips("h").items.map { it.id })
        assertEquals(1, model.hop("h")?.fileCount)
        reload.countDown()
        waitFor { model.plan?.storage?.usedBytes == 0L }
    }

    /** Deleting two clips quickly: the plan read after the second wins, whichever answers last. */
    @Test
    fun aLaterPlanReadingWins() {
        replies["/api/me/hops"] = """{"hops":[${hop("h", 1, 2)}]}"""
        replies["/api/me/plan"] = """{"plan":"free","storage":{"usedBytes":9,"limitBytes":10},"revision":1}"""
        replies["/api/me/files?hopId=h"] = """{"files":[${clip("c2", "h", 2)},${clip("c1", "h", 1)}],"nextCursor":null}"""
        replies["/api/me/files/c2"] = """{"ok":true}"""
        replies["/api/me/files/c1"] = """{"ok":true}"""
        val model = model()
        model.refresh()
        waitFor { model.clips("h").loadedOnce && model.plan != null }
        // The first reading after a delete answers slowly, with the older figure.
        firstReplies["/api/me/plan"] = """{"plan":"free","storage":{"usedBytes":5,"limitBytes":10},"revision":1}""" to 400L
        replies["/api/me/plan"] = """{"plan":"free","storage":{"usedBytes":0,"limitBytes":10},"revision":1}"""
        // Two deletes, the second confirmed while the first is still finishing.
        kotlinx.coroutines.runBlocking {
            val first = kotlinx.coroutines.CoroutineScope(Dispatchers.Default).launch { model.delete(model.clips("h").items[0]) }
            Thread.sleep(100)
            model.delete(model.clips("h").items[0])
            first.join()
        }
        Thread.sleep(300)
        assertEquals(0L, model.plan?.storage?.usedBytes)
    }

    /** A delete during a refresh that read the totals from before it: the refresh starts over. */
    @Test
    fun aDeleteDuringARefreshKeepsTotalsRight() {
        replies["/api/me/hops"] = """{"hops":[${hop("h", 1, 2)}]}"""
        replies["/api/me/plan"] = """{"plan":"free","storage":{"usedBytes":1,"limitBytes":10},"revision":1}"""
        replies["/api/me/files?hopId=h"] = """{"files":[${clip("c2", "h", 2)},${clip("c1", "h", 1)}],"nextCursor":null}"""
        replies["/api/me/files/c2"] = """{"ok":true}"""
        val model = model()
        model.refresh()
        waitFor { model.clips("h").loadedOnce }
        // A slow refresh that read the event before the delete…
        firstReplies["/api/me/hops"] = """{"hops":[${hop("h", 1, 2)}]}""" to 400L
        replies["/api/me/hops"] = """{"hops":[${hop("h", 1, 1)}]}"""
        replies["/api/me/files?hopId=h"] = """{"files":[${clip("c1", "h", 1)}],"nextCursor":null}"""
        model.refresh(pulled = true)
        Thread.sleep(50)
        kotlinx.coroutines.runBlocking { model.delete(model.clips("h").items[0]) }
        Thread.sleep(700)
        waitFor { !model.isRefreshing }
        assertEquals(1, model.hop("h")?.fileCount)
        assertEquals(listOf("c1"), model.clips("h").items.map { it.id })
    }

    /** Offline before anything loaded: the inbox says so; with events shown, they stay. */
    @Test
    fun failsOnlyWhenThereIsNothingToShow() {
        val model = model()
        model.refresh()
        waitFor { model.phase is InboxModel.Phase.Failed }
        assertNull(model.plan)
    }

    /** Inbox clips say whether they're in Highlights; servers from before Highlights leave it out. */
    @Test
    fun readsWhetherClipsAreKept() {
        replies["/api/me/hops"] = """{"hops":[${hop("h", 1, 3)}]}"""
        replies["/api/me/plan"] = """{"plan":"free","storage":{"usedBytes":1,"limitBytes":10},"revision":1,"expiring":{"clips":2,"on":"2026-12-20","at":1,"highlights":1},"highlights":{"clips":1,"graceDays":15}}"""
        replies["/api/me/files?hopId=h"] = """{"files":[${clip("c3", "h", 3, kept = true)},${clip("c2", "h", 2, kept = false)},${clip("c1", "h", 1)}],"nextCursor":null}"""
        val model = model()
        model.refresh()
        waitFor { model.clips("h").loadedOnce && model.plan != null }
        assertEquals(listOf(true, false, false), model.clips("h").items.map { it.kept })
        assertEquals(1, model.plan!!.highlightClips)
        assertEquals(15, model.plan!!.highlights?.graceDays)
        assertEquals(1, model.plan!!.expiring?.highlights)
        // Hop+ ended with some left: they still show, and can't be changed.
        assertTrue(model.showsHighlights)
        assertFalse(model.canChangeHighlights)
    }

    /** Highlights' card: with Hop+ even when empty, never on a free plan without any. */
    @Test
    fun showsHighlightsWithPlusOrWithSomeLeft() {
        replies["/api/me/hops"] = """{"hops":[]}"""
        replies["/api/me/plan"] = """{"plan":"free","storage":{"usedBytes":1,"limitBytes":10},"revision":1,"highlights":{"clips":0,"graceDays":15}}"""
        val model = model()
        model.refresh()
        waitFor { model.plan != null }
        assertFalse(model.showsHighlights)
        // And without asking for a cover.
        assertTrue(recorded.none { it.first == "/api/me/highlights" })

        replies["/api/me/plan"] = """{"plan":"plus","storage":{"usedBytes":1,"limitBytes":10},"revision":2,"highlights":{"clips":0,"graceDays":15}}"""
        replies["/api/me/highlights?limit=3"] = """{"files":[],"nextCursor":null}"""
        model.refresh()
        waitFor { model.plan?.isPlus == true }
        assertTrue(model.showsHighlights)
        assertTrue(model.canChangeHighlights)
    }

    /** Highlights page like an event, and the card's cover is their newest three. */
    @Test
    fun loadsHighlightsAndTheirCover() {
        replies["/api/me/hops"] = """{"hops":[${hop("a", 2, 1)},${hop("b", 1, 2)}]}"""
        replies["/api/me/plan"] = plusPlan
        replies["/api/me/highlights?limit=3"] = """{"files":[${clip("a1", "a", 5, kept = true)},${clip("b2", "b", 4, kept = true)}],"nextCursor":null}"""
        replies["/api/me/highlights"] = """{"files":[${clip("a1", "a", 5, kept = true)}],"nextCursor":"4:a1"}"""
        replies["/api/me/highlights?cursor=4%3Aa1"] = """{"files":[${clip("b2", "b", 4, kept = true)}],"nextCursor":null}"""
        val model = model()
        model.refresh()
        waitFor { model.highlightsCover.size == 2 }
        assertEquals(listOf("a1", "b2"), model.highlightsCover.map { it.id })
        // The list itself loads when Highlights open, not with every refresh before then.
        assertFalse(model.clips(InboxModel.HIGHLIGHTS).loadedOnce)

        model.loadMore(InboxModel.HIGHLIGHTS)
        waitFor { model.clips(InboxModel.HIGHLIGHTS).loadedOnce }
        model.loadMoreNear(InboxModel.HIGHLIGHTS, "a1")
        waitFor { model.clips(InboxModel.HIGHLIGHTS).items.size == 2 }
        assertEquals(listOf("a1", "b2"), model.clips(InboxModel.HIGHLIGHTS).items.map { it.id })
        assertFalse(model.clips(InboxModel.HIGHLIGHTS).hasMore)
    }

    /** Keeping shows at once wherever the clip is listed, and says how many went in. */
    @Test
    fun keepingShowsAtOnce() {
        replies["/api/me/hops"] = """{"hops":[${hop("h", 1, 2)}]}"""
        replies["/api/me/plan"] = plusPlan
        replies["/api/me/highlights?limit=3"] = """{"files":[],"nextCursor":null}"""
        replies["/api/me/files?hopId=h"] = """{"files":[${clip("c2", "h", 2)},${clip("c1", "h", 1)}],"nextCursor":null}"""
        replies["/api/me/highlights/add"] = """{"ids":["c2"]}"""
        val model = model()
        model.refresh()
        waitFor { model.clips("h").loadedOnce && model.plan != null }
        // The answer waits, to see the star before it.
        val answer = CountDownLatch(1)
        holds["/api/me/highlights/add"] = answer
        val result = kotlinx.coroutines.CoroutineScope(Dispatchers.Default).async { model.changeHighlights(listOf(model.clips("h").items[0]), keep = true) }
        // Asked: the star shows while it's on its way.
        waitFor { recorded.any { it.first == "/api/me/highlights/add" } }
        assertTrue(model.isChangingHighlights)
        assertEquals(listOf(true, false), model.clips("h").items.map { it.kept })
        // One change at a time.
        assertEquals(InboxModel.HighlightsChange.Skipped, kotlinx.coroutines.runBlocking { model.changeHighlights(model.clips("h").items, keep = true) })
        answer.countDown()
        assertEquals(InboxModel.HighlightsChange.Changed(1), kotlinx.coroutines.runBlocking { result.await() })
        assertFalse(model.isChangingHighlights)
        assertEquals(listOf(true, false), model.clips("h").items.map { it.kept })
    }

    /** A failed keep goes back to how it was. */
    @Test
    fun aFailedKeepRollsBack() {
        replies["/api/me/hops"] = """{"hops":[${hop("h", 1, 2)}]}"""
        replies["/api/me/plan"] = plusPlan
        replies["/api/me/highlights?limit=3"] = """{"files":[${clip("c1", "h", 1, kept = true)}],"nextCursor":null}"""
        replies["/api/me/files?hopId=h"] = """{"files":[${clip("c2", "h", 2)},${clip("c1", "h", 1, kept = true)}],"nextCursor":null}"""
        errors["/api/me/highlights/add"] = 500 to """{"error":"internal"}"""
        val model = model()
        model.refresh()
        waitFor { model.clips("h").loadedOnce && model.plan != null }
        val failed = runCatching { kotlinx.coroutines.runBlocking { model.changeHighlights(model.clips("h").items, keep = true) } }
        assertTrue(failed.exceptionOrNull() is com.onmyhop.app.core.ApiError)
        assertEquals(listOf(false, true), model.clips("h").items.map { it.kept })
        assertFalse(model.isChangingHighlights)
    }

    /**
     * A clip taken out leaves Highlights at once. If that fails, it comes
     * back to their list and cover where it was, though the reload after
     * fails too, as it would offline.
     */
    @Test
    fun aFailedRemovalPutsClipsBack() {
        replies["/api/me/hops"] = """{"hops":[${hop("h", 1, 3)}]}"""
        replies["/api/me/plan"] = plusPlan
        val kept = listOf(clip("c3", "h", 3, kept = true), clip("c2", "h", 2, kept = true), clip("c1", "h", 1, kept = true))
        replies["/api/me/files?hopId=h"] = """{"files":[${kept.joinToString(",")}],"nextCursor":null}"""
        replies["/api/me/highlights?limit=3"] = """{"files":[${kept.joinToString(",")}],"nextCursor":null}"""
        replies["/api/me/highlights"] = """{"files":[${kept.joinToString(",")}],"nextCursor":null}"""
        val model = model()
        model.refresh()
        model.loadMore(InboxModel.HIGHLIGHTS)
        waitFor { model.clips("h").loadedOnce && model.clips(InboxModel.HIGHLIGHTS).loadedOnce && model.highlightsCover.size == 3 && !model.isRefreshing }
        Thread.sleep(100)

        val offline = 500 to """{"error":"internal"}"""
        errors["/api/me/highlights/remove"] = offline
        errors["/api/me/highlights"] = offline
        errors["/api/me/highlights?limit=3"] = offline
        val answer = CountDownLatch(1)
        holds["/api/me/highlights/remove"] = answer
        val chosen = model.clips(InboxModel.HIGHLIGHTS).items.filter { it.id != "c2" }
        val result = CoroutineScope(Dispatchers.Default).async { runCatching { model.changeHighlights(chosen, keep = false) } }
        // Asked: they're out while it's on its way.
        waitFor { recorded.any { it.first == "/api/me/highlights/remove" } }
        assertEquals(listOf("c2"), model.clips(InboxModel.HIGHLIGHTS).items.map { it.id })
        assertEquals(listOf("c2"), model.highlightsCover.map { it.id })

        answer.countDown()
        val failed = kotlinx.coroutines.runBlocking { result.await() }
        assertTrue(failed.exceptionOrNull() is com.onmyhop.app.core.ApiError)
        Thread.sleep(300)
        waitFor { !model.clips(InboxModel.HIGHLIGHTS).isLoading }
        assertEquals(listOf("c3", "c2", "c1"), model.clips(InboxModel.HIGHLIGHTS).items.map { it.id })
        assertTrue(model.clips(InboxModel.HIGHLIGHTS).items.all { it.kept })
        assertEquals(listOf("c3", "c2", "c1"), model.highlightsCover.map { it.id })
        assertEquals(listOf(true, true, true), model.clips("h").items.map { it.kept })
    }

    /**
     * Without Hop+ nothing is sent: the athlete hears why. If it ended since
     * the plan was read, the server says so, and the clips go back.
     */
    @Test
    fun keepingNeedsHopPlus() {
        replies["/api/me/hops"] = """{"hops":[${hop("h", 1, 1)}]}"""
        replies["/api/me/plan"] = """{"plan":"free","storage":{"usedBytes":1,"limitBytes":10},"revision":1,"highlights":{"clips":0,"graceDays":15}}"""
        replies["/api/me/files?hopId=h"] = """{"files":[${clip("c1", "h", 1)}],"nextCursor":null}"""
        val model = model()
        model.refresh()
        waitFor { model.clips("h").loadedOnce && model.plan != null }
        val clip = model.clips("h").items[0]
        assertEquals(InboxModel.HighlightsChange.NeedsPlus(ended = false), kotlinx.coroutines.runBlocking { model.changeHighlights(listOf(clip), keep = true) })
        assertTrue(recorded.none { it.first == "/api/me/highlights/add" })

        // Hop+ as far as the app knows; it ended meanwhile, with Highlights left.
        replies["/api/me/plan"] = plusPlan
        model.refreshPlan()
        waitFor { model.plan?.isPlus == true }
        errors["/api/me/highlights/add"] = 403 to """{"error":"hop_plus_required","message":"Highlights come with Hop+."}"""
        replies["/api/me/plan"] = """{"plan":"free","storage":{"usedBytes":1,"limitBytes":10},"revision":2,"highlights":{"clips":3,"graceDays":15}}"""
        val ended = kotlinx.coroutines.runBlocking { model.changeHighlights(listOf(clip), keep = true) }
        assertEquals(InboxModel.HighlightsChange.NeedsPlus(ended = true), ended)
        assertFalse(model.clips("h").items[0].kept)
        assertFalse(model.canChangeHighlights)
    }

    /** More than 100 clips go 100 to a request, and the count adds them up. */
    @Test
    fun keepsAHundredAtATime() {
        val clips = (250 downTo 1).map { clip("c$it", "h", it.toLong()) }
        replies["/api/me/hops"] = """{"hops":[${hop("h", 1, 250)}]}"""
        replies["/api/me/plan"] = plusPlan
        replies["/api/me/highlights?limit=3"] = """{"files":[],"nextCursor":null}"""
        replies["/api/me/files?hopId=h"] = """{"files":[${clips.joinToString(",")}],"nextCursor":null}"""
        // Each answer: every clip asked for went in.
        echoes += "/api/me/highlights/add"
        val model = model()
        model.refresh()
        waitFor { model.clips("h").items.size == 250 && model.plan != null }
        val ids = model.clips("h").items.map { it.id }
        val result = kotlinx.coroutines.runBlocking { model.changeHighlights(model.clips("h").items, keep = true) }
        val asked = askedIds("/api/me/highlights/add")
        assertEquals(listOf(100, 100, 50), asked.map { it.size })
        assertEquals(ids, asked.flatten())
        assertEquals(InboxModel.HighlightsChange.Changed(250), result)
        assertTrue(model.clips("h").items.all { it.kept })
    }

    /**
     * Taken out of Highlights, a clip leaves their list and cover at once, and
     * a reload that was already on its way can't bring it back.
     */
    @Test
    fun aRefreshUnderWayCantUndoAChange() {
        replies["/api/me/hops"] = """{"hops":[${hop("h", 1, 2)}]}"""
        replies["/api/me/plan"] = plusPlan
        replies["/api/me/files?hopId=h"] = """{"files":[${clip("c2", "h", 2, kept = true)},${clip("c1", "h", 1)}],"nextCursor":null}"""
        replies["/api/me/highlights?limit=3"] = """{"files":[${clip("c2", "h", 2, kept = true)}],"nextCursor":null}"""
        replies["/api/me/highlights"] = """{"files":[${clip("c2", "h", 2, kept = true)}],"nextCursor":null}"""
        val model = model()
        model.refresh()
        model.loadMore(InboxModel.HIGHLIGHTS)
        waitFor { model.clips("h").loadedOnce && model.clips(InboxModel.HIGHLIGHTS).loadedOnce && model.highlightsCover.isNotEmpty() }

        // A refresh reads everything as it was, and answers after the change.
        val stale = CountDownLatch(1)
        holds["/api/me/files?hopId=h"] = stale
        holds["/api/me/highlights"] = stale
        holds["/api/me/highlights?limit=3"] = stale
        model.refresh()
        waitFor { model.clips("h").isLoading && model.clips(InboxModel.HIGHLIGHTS).isLoading }
        // Reads from after the change know c2 is out.
        replies["/api/me/files?hopId=h"] = """{"files":[${clip("c2", "h", 2, kept = false)},${clip("c1", "h", 1)}],"nextCursor":null}"""
        replies["/api/me/highlights?limit=3"] = """{"files":[],"nextCursor":null}"""
        replies["/api/me/highlights"] = """{"files":[],"nextCursor":null}"""
        replies["/api/me/highlights/remove"] = """{"ids":["c2"]}"""
        val removed = kotlinx.coroutines.runBlocking { model.changeHighlights(listOf(model.clips("h").items[0]), keep = false) }
        assertEquals(InboxModel.HighlightsChange.Changed(1), removed)
        assertTrue(model.clips(InboxModel.HIGHLIGHTS).items.isEmpty())
        assertTrue(model.highlightsCover.isEmpty())
        assertEquals(listOf(false, false), model.clips("h").items.map { it.kept })
        stale.countDown()
        Thread.sleep(300)
        waitFor { !model.clips("h").isLoading && !model.clips(InboxModel.HIGHLIGHTS).isLoading }
        // The stale pages said c2 was kept: the confirmed change stands.
        assertEquals(listOf(false, false), model.clips("h").items.map { it.kept })
        assertTrue(model.clips(InboxModel.HIGHLIGHTS).items.none { it.id == "c2" })
        assertTrue(model.highlightsCover.none { it.id == "c2" })

        // Later reads, after the change, are the truth again: kept on the website, say.
        replies["/api/me/files?hopId=h"] = """{"files":[${clip("c2", "h", 2, kept = true)},${clip("c1", "h", 1)}],"nextCursor":null}"""
        holds.clear()
        model.refresh()
        waitFor { model.clips("h").items.firstOrNull()?.kept == true }
    }

    /** Deleting a clip takes it out of Highlights' list and cover, and the cover fills up again. */
    @Test
    fun deletingTakesAClipOutOfHighlights() {
        replies["/api/me/hops"] = """{"hops":[${hop("h", 1, 2)}]}"""
        replies["/api/me/plan"] = plusPlan
        replies["/api/me/files?hopId=h"] = """{"files":[${clip("c2", "h", 2, kept = true)},${clip("c1", "h", 1, kept = true)}],"nextCursor":null}"""
        replies["/api/me/highlights?limit=3"] = """{"files":[${clip("c2", "h", 2, kept = true)},${clip("c1", "h", 1, kept = true)}],"nextCursor":null}"""
        replies["/api/me/highlights"] = """{"files":[${clip("c2", "h", 2, kept = true)},${clip("c1", "h", 1, kept = true)}],"nextCursor":null}"""
        replies["/api/me/files/c2"] = """{"ok":true}"""
        val model = model()
        model.refresh()
        model.loadMore(InboxModel.HIGHLIGHTS)
        waitFor { model.clips("h").loadedOnce && model.clips(InboxModel.HIGHLIGHTS).loadedOnce && model.highlightsCover.size == 2 && !model.isRefreshing }
        Thread.sleep(100)
        replies["/api/me/highlights?limit=3"] = """{"files":[${clip("c1", "h", 1, kept = true)}],"nextCursor":null}"""
        kotlinx.coroutines.runBlocking { model.delete(model.clips(InboxModel.HIGHLIGHTS).items[0]) }
        assertEquals(listOf("c1"), model.clips(InboxModel.HIGHLIGHTS).items.map { it.id })
        assertEquals(listOf("c1"), model.clips("h").items.map { it.id })
        assertEquals(listOf("c1"), model.highlightsCover.map { it.id })
    }

    /** Blocking a sender takes their clips out of Highlights too. */
    @Test
    fun blockingTakesClipsOutOfHighlights() {
        replies["/api/me/hops"] = """{"hops":[${hop("h", 1, 2)}]}"""
        replies["/api/me/plan"] = plusPlan
        replies["/api/me/files?hopId=h"] = """{"files":[${clip("c2", "h", 2, kept = true)},${clip("c1", "h", 1, kept = true)}],"nextCursor":null}"""
        replies["/api/me/highlights?limit=3"] = """{"files":[${clip("c2", "h", 2, kept = true)},${clip("c1", "h", 1, kept = true)}],"nextCursor":null}"""
        replies["/api/me/highlights"] = """{"files":[${clip("c2", "h", 2, kept = true)},${clip("c1", "h", 1, kept = true)}],"nextCursor":null}"""
        replies["/api/me/files/c2/block"] = """{"ok":true,"removed":1,"removedIds":["c2"]}"""
        val model = model()
        model.refresh()
        model.loadMore(InboxModel.HIGHLIGHTS)
        waitFor { model.clips(InboxModel.HIGHLIGHTS).loadedOnce && model.highlightsCover.size == 2 && !model.isRefreshing }
        kotlinx.coroutines.runBlocking { model.block(model.clips(InboxModel.HIGHLIGHTS).items[0]) }
        assertEquals(listOf("c1"), model.clips(InboxModel.HIGHLIGHTS).items.map { it.id })
        assertEquals(listOf("c1"), model.highlightsCover.map { it.id })
        // The reload after the block (whose replies still list c2) leaves it out.
        Thread.sleep(300)
        waitFor { !model.isRefreshing && !model.clips(InboxModel.HIGHLIGHTS).isLoading }
        assertEquals(listOf("c1"), model.clips(InboxModel.HIGHLIGHTS).items.map { it.id })
        assertEquals(listOf("c1"), model.highlightsCover.map { it.id })
    }

    /** As many as the API takes at once: the same as packages/shared says. */
    @Test
    fun keepsAsManyAtOnceAsTheApiTakes() {
        val source = repositoryFile("packages/shared/src/limits.ts").readText()
        val shared = Regex("""MAX_HIGHLIGHTS_PER_REQUEST = (\d+);""").find(source)?.groupValues?.get(1)?.toInt()
        assertEquals(shared, InboxModel.MAX_HIGHLIGHTS_PER_REQUEST)
    }

    private fun waitFor(condition: () -> Boolean) {
        val until = System.currentTimeMillis() + 5_000
        while (!condition() && System.currentTimeMillis() < until) Thread.sleep(10)
        assertTrue("timed out", condition())
    }
}
