package com.onmyhop.app.feature.inbox

import android.text.format.DateUtils
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.FabPosition
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LoadingIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.MediumFlexibleTopAppBar
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.scale
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.semantics.toggleableState
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.onmyhop.app.R
import com.onmyhop.app.auth.Session
import com.onmyhop.app.core.ApiError
import com.onmyhop.app.core.Clip
import com.onmyhop.app.design.sharedContainer
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

/**
 * A list of clips as a grid of tall tiles, newest first, loading more as
 * they scroll: an event's, or Highlights'. A long press, or Select, chooses
 * clips to keep in Highlights or take out of them ([highlights] says which,
 * if either), save, share or delete together.
 */
@Composable
internal fun ClipGridScreen(
    listId: String,
    title: String,
    subtitle: String?,
    model: InboxModel,
    session: Session,
    transfers: ClipTransfers,
    onBack: () -> Unit,
    openClip: (String) -> Unit,
    /** Marks clips in Highlights: not in Highlights itself, where they all are. */
    showKept: Boolean,
    highlights: HighlightsAction?,
    sharedKey: String,
    header: (@Composable () -> Unit)? = null,
    empty: @Composable ColumnScope.() -> Unit,
) {
    val state by session.state.collectAsStateWithLifecycle()
    val list = model.clips(listId)
    val scroll = TopAppBarDefaults.exitUntilCollapsedScrollBehavior()
    val snackbar = remember { SnackbarHostState() }
    val scope = rememberCoroutineScope()
    val keeper = rememberHighlightsKeeper(model, snackbar)
    val transfer by transfers.current.collectAsStateWithLifecycle()
    val offline = stringResource(R.string.offline)

    var selecting by rememberSaveable { mutableStateOf(false) }
    var selected by rememberSaveable { mutableStateOf(emptySet<String>()) }
    var deleting by remember { mutableStateOf(false) }
    var confirmingDelete by remember { mutableStateOf(false) }
    // Only clips still here count: one deleted elsewhere (or taken out of Highlights) drops out.
    val chosen = list.items.filter { it.id in selected }
    val busy = deleting || model.isChangingHighlights

    fun stopSelecting() {
        selecting = false
        selected = emptySet()
    }

    fun toggle(clip: Clip) {
        selected = if (clip.id in selected) selected - clip.id else selected + clip.id
    }

    BackHandler(enabled = selecting) { stopSelecting() }
    LaunchedEffect(listId) { if (!list.loadedOnce) model.loadMore(listId) }
    // Nothing left to choose from: done choosing.
    LaunchedEffect(selecting, list.loadedOnce, list.items.isEmpty()) {
        if (selecting && list.loadedOnce && list.items.isEmpty()) stopSelecting()
    }
    TransferResults(transfers, snackbar, mimeOf = { id -> list.items.firstOrNull { it.id == id }?.mime })

    Scaffold(
        modifier = Modifier
            .sharedContainer(sharedKey, MaterialTheme.shapes.extraLarge)
            .nestedScroll(scroll.nestedScrollConnection),
        topBar = {
            MediumFlexibleTopAppBar(
                title = {
                    Text(
                        if (selecting) pluralStringResource(R.plurals.selected_count, chosen.size, chosen.size) else title,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                },
                subtitle = subtitle?.takeIf { !selecting }?.let { { Text(it) } },
                navigationIcon = {
                    if (selecting) {
                        IconButton(onClick = ::stopSelecting) {
                            Icon(painterResource(R.drawable.ic_close), stringResource(R.string.select_done))
                        }
                    } else {
                        IconButton(onClick = onBack) {
                            Icon(painterResource(R.drawable.ic_arrow_back), stringResource(R.string.back))
                        }
                    }
                },
                actions = {
                    when {
                        selecting && chosen.size < list.items.size -> IconButton(onClick = { selected = list.items.mapTo(LinkedHashSet()) { it.id } }) {
                            Icon(painterResource(R.drawable.ic_select_all), stringResource(R.string.select_all))
                        }
                        selecting -> IconButton(onClick = { selected = emptySet() }) {
                            Icon(painterResource(R.drawable.ic_deselect), stringResource(R.string.select_none))
                        }
                        list.items.isNotEmpty() -> IconButton(onClick = { selecting = true }) {
                            Icon(painterResource(R.drawable.ic_checklist), stringResource(R.string.select))
                        }
                    }
                },
                scrollBehavior = scroll,
            )
        },
        snackbarHost = { SnackbarHost(snackbar) },
        floatingActionButton = {
            if (selecting) {
                SelectionToolbar(
                    count = chosen.size,
                    transfer = transfer,
                    highlights = highlights,
                    busy = busy,
                    onHighlights = {
                        scope.launch {
                            if (keeper.change(chosen, keep = highlights == HighlightsAction.Keep)) stopSelecting()
                        }
                    },
                    onSave = { transfers.save(chosen) { model.url(it, download = true) } },
                    onShare = { transfers.share(chosen) { model.url(it, download = true) } },
                    onDelete = { confirmingDelete = true },
                )
            }
        },
        floatingActionButtonPosition = FabPosition.Center,
    ) { padding ->
        PullToRefreshBox(
            isRefreshing = model.isRefreshing,
            onRefresh = { model.refresh(state.me?.activeHopId, pulled = true) },
            modifier = Modifier.fillMaxSize().padding(padding),
        ) {
            if (list.loadedOnce && list.items.isEmpty()) {
                Centered { Column(horizontalAlignment = Alignment.CenterHorizontally, content = empty) }
                return@PullToRefreshBox
            }
            LazyVerticalGrid(
                columns = GridCells.Adaptive(108.dp),
                // Room below for the selection's toolbar, so it never hides the last row.
                contentPadding = PaddingValues(start = 4.dp, end = 4.dp, bottom = if (selecting) 112.dp else 24.dp),
                horizontalArrangement = Arrangement.spacedBy(4.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
                modifier = Modifier.fillMaxSize(),
            ) {
                header?.let { content ->
                    item(span = { GridItemSpan(maxLineSpan) }, key = "header") {
                        Box(Modifier.padding(start = 12.dp, end = 12.dp, bottom = 12.dp)) { content() }
                    }
                }
                items(list.items, key = { it.id }) { clip ->
                    ClipTile(
                        clip = clip,
                        showKept = showKept,
                        selecting = selecting,
                        selected = clip.id in selected,
                        onClick = { if (selecting) toggle(clip) else openClip(clip.id) },
                        onLongClick = {
                            selecting = true
                            toggle(clip)
                        },
                    )
                    // Near the end: the next page.
                    if (clip.id == list.items.lastOrNull()?.id) {
                        LaunchedEffect(clip.id) { model.loadMore(listId) }
                    }
                }
                item(span = { GridItemSpan(maxLineSpan) }, key = "footer") {
                    Box(Modifier.fillMaxWidth().padding(24.dp), contentAlignment = Alignment.Center) {
                        when {
                            list.isLoading -> LoadingIndicator(Modifier.size(48.dp))
                            // Before the spinner for a first page: that page may be what failed.
                            list.failed -> Column(horizontalAlignment = Alignment.CenterHorizontally) {
                                Text(
                                    stringResource(R.string.offline),
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                                OutlinedButton(onClick = { model.loadMore(listId) }, Modifier.padding(top = 8.dp)) {
                                    Text(stringResource(R.string.try_again))
                                }
                            }
                            !list.loadedOnce -> LoadingIndicator(Modifier.size(48.dp))
                        }
                    }
                }
            }
        }
    }

    if (confirmingDelete) {
        val gone = chosen
        ConfirmDeleteDialog(
            count = gone.size,
            onDismiss = { confirmingDelete = false },
            onConfirm = {
                confirmingDelete = false
                deleting = true
                scope.launch {
                    try {
                        model.delete(gone)
                        stopSelecting()
                    } catch (error: CancellationException) {
                        throw error
                    } catch (error: Exception) {
                        // Those deleted before it failed have gone from the grid; the rest stay chosen.
                        snackbar.showSnackbar((error as? ApiError)?.message ?: offline)
                    } finally {
                        deleting = false
                    }
                }
            },
        )
    }
}

/**
 * A clip in the grid: its thumbnail, who sent it, whether it's a video, and
 * (where [showKept]) a star when it's in Highlights. While choosing, a
 * circle says whether it's chosen.
 */
@Composable
private fun ClipTile(
    clip: Clip,
    showKept: Boolean,
    selecting: Boolean,
    selected: Boolean,
    onClick: () -> Unit,
    onLongClick: () -> Unit,
) {
    val shape = MaterialTheme.shapes.medium
    val sender = clip.contributorName ?: stringResource(R.string.someone)
    val from = stringResource(if (clip.isVideo) R.string.clip_video_from else R.string.clip_photo_from, sender)
    val description = if (showKept && clip.kept) stringResource(R.string.clip_in_highlights, from) else from
    val sent = DateUtils.getRelativeTimeSpanString(clip.createdAt).toString()
    val selectLabel = stringResource(R.string.select)
    val shrink = if (selected) 0.9f else 1f
    Box(
        Modifier
            .aspectRatio(9f / 16f)
            .clip(shape)
            .combinedClickable(onClick = onClick, onLongClick = if (selecting) null else onLongClick, onLongClickLabel = selectLabel)
            .clearAndSetSemantics {
                contentDescription = description
                stateDescription = sent
                if (selecting) {
                    role = Role.Checkbox
                    toggleableState = ToggleableState(selected)
                } else {
                    role = Role.Button
                }
            },
    ) {
        Box(Modifier.fillMaxSize().scale(shrink).clip(shape)) {
            ClipThumbnail(clip, Modifier.fillMaxSize())
            Box(
                Modifier.fillMaxWidth().height(56.dp).align(Alignment.BottomCenter).background(
                    Brush.verticalGradient(listOf(Color.Transparent, Color.Black.copy(alpha = 0.55f))),
                ),
            )
            ContributorLabel(
                clip,
                Modifier.align(Alignment.BottomStart).padding(7.dp),
            )
            if (clip.isVideo) {
                Icon(
                    painterResource(R.drawable.ic_play_arrow_filled),
                    contentDescription = null,
                    tint = Color.White,
                    modifier = Modifier.align(Alignment.TopEnd).padding(6.dp).size(18.dp),
                )
            }
            if (showKept && clip.kept && !selecting) {
                Box(
                    Modifier.align(Alignment.TopStart).padding(6.dp).size(22.dp).background(Color.Black.copy(alpha = 0.45f), CircleShape),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(painterResource(R.drawable.ic_star_filled), contentDescription = null, tint = Color.White, modifier = Modifier.size(14.dp))
                }
            }
        }
        if (selecting) {
            val check = Modifier.align(Alignment.TopStart).padding(6.dp).size(24.dp)
            if (selected) {
                Icon(
                    painterResource(R.drawable.ic_check_circle_filled),
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.primary,
                    modifier = check.background(MaterialTheme.colorScheme.onPrimary, CircleShape),
                )
            } else {
                Box(check.border(2.dp, Color.White, CircleShape).background(Color.Black.copy(alpha = 0.2f), CircleShape))
            }
        }
    }
}
