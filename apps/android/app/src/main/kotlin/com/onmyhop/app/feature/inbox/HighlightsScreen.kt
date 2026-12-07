package com.onmyhop.app.feature.inbox

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.onmyhop.app.R
import com.onmyhop.app.auth.Session
import com.onmyhop.app.core.Clip
import com.onmyhop.app.design.PaletteColor
import com.onmyhop.app.design.sharedContainer

/**
 * The clips the athlete chose to keep, from every event, as an event's
 * grid: to watch, save, share, delete, and with Hop+ to take out of
 * Highlights. Once Hop+ has ended they're there to watch, save and delete
 * only, and a nudge says when they'll go.
 */
@Composable
fun HighlightsScreen(
    model: InboxModel,
    session: Session,
    transfers: ClipTransfers,
    onBack: () -> Unit,
    openClip: (String) -> Unit,
) {
    val plan = model.plan
    val list = model.clips(InboxModel.HIGHLIGHTS)
    val free = plan?.isFree == true
    ClipGridScreen(
        listId = InboxModel.HIGHLIGHTS,
        title = stringResource(R.string.highlights),
        subtitle = if (list.loadedOnce) highlightsSummary(plan?.highlights?.clips ?: list.items.size) else null,
        model = model,
        session = session,
        transfers = transfers,
        onBack = onBack,
        openClip = openClip,
        showKept = false,
        // Once Hop+ has ended, Highlights stay as they are.
        highlights = if (model.canChangeHighlights) HighlightsAction.Remove else null,
        sharedKey = "highlights",
        header = plan?.takeIf { free && it.highlightClips > 0 }?.let { { HighlightsNudge(it) } },
    ) {
        Icon(painterResource(R.drawable.ic_star), null, Modifier.size(48.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
        Text(
            stringResource(if (free) R.string.highlights_empty_free_title else R.string.highlights_empty_title),
            style = MaterialTheme.typography.titleLarge,
            textAlign = TextAlign.Center,
            modifier = Modifier.padding(top = 16.dp),
        )
        Text(
            stringResource(if (free) R.string.highlights_empty_free_message else R.string.highlights_empty_message),
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            textAlign = TextAlign.Center,
            modifier = Modifier.padding(top = 8.dp),
        )
    }
}

/** "12 clips", or what Highlights are for while there are none. */
@Composable
fun highlightsSummary(clips: Int): String =
    if (clips == 0) stringResource(R.string.highlights_none) else pluralStringResource(R.plurals.clip_count, clips, clips)

/**
 * Highlights, first among the inbox's events: the newest clips kept as the
 * cover (or a star while there are none), with a word that they're Hop+'s.
 */
@Composable
fun HighlightsCard(cover: List<Clip>, clips: Int, color: PaletteColor, onOpen: () -> Unit, modifier: Modifier = Modifier) {
    val shape = MaterialTheme.shapes.extraLarge
    val openLabel = stringResource(R.string.highlights_open)
    Box(
        modifier
            .fillMaxWidth()
            .height(236.dp)
            .sharedContainer("highlights", shape)
            .clip(shape)
            .clickable(onClickLabel = openLabel, role = Role.Button, onClick = onOpen),
        contentAlignment = Alignment.BottomStart,
    ) {
        if (clips == 0 || cover.isEmpty()) {
            Box(
                Modifier.fillMaxSize().background(
                    Brush.linearGradient(listOf(color.color.copy(alpha = 0.55f), color.color.copy(alpha = 0.15f))),
                ),
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    painterResource(R.drawable.ic_star_filled),
                    contentDescription = null,
                    tint = Color.White.copy(alpha = 0.9f),
                    modifier = Modifier.fillMaxHeight(0.4f).offset(y = (-24).dp),
                )
            }
        } else {
            Mosaic(cover, color)
        }
        Box(
            Modifier.fillMaxSize().background(
                Brush.verticalGradient(0.45f to Color.Transparent, 1f to Color.Black.copy(alpha = 0.72f)),
            ),
        )
        Column(Modifier.padding(18.dp)) {
            PlusBadge(Modifier.padding(bottom = 8.dp))
            Text(
                stringResource(R.string.highlights),
                style = MaterialTheme.typography.headlineSmallEmphasized,
                color = Color.White,
            )
            Text(highlightsSummary(clips), style = MaterialTheme.typography.bodyMedium, color = Color.White.copy(alpha = 0.85f))
        }
    }
}

/** A small "Hop+" on the card: Highlights are a Hop+ feature. */
@Composable
private fun PlusBadge(modifier: Modifier = Modifier) {
    Surface(
        modifier = modifier,
        shape = MaterialTheme.shapes.extraLarge,
        color = Color.Black.copy(alpha = 0.45f),
        contentColor = Color.White,
    ) {
        Row(
            Modifier.padding(horizontal = 10.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Icon(painterResource(R.drawable.ic_star_filled), null, Modifier.size(14.dp))
            Text("Hop+", style = MaterialTheme.typography.labelMedium)
        }
    }
}
