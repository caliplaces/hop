package com.onmyhop.app.feature.inbox

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.onmyhop.app.R
import com.onmyhop.app.auth.Session
import com.onmyhop.app.core.Clip

/**
 * One event's clips as a grid, newest first, with a star on those in
 * Highlights. Chosen together, they can be kept in Highlights too.
 */
@Composable
fun EventScreen(
    hopId: String,
    model: InboxModel,
    session: Session,
    transfers: ClipTransfers,
    onBack: () -> Unit,
    openClip: (String) -> Unit,
) {
    val context = LocalContext.current
    val hop = model.hop(hopId)
    ClipGridScreen(
        listId = hopId,
        title = hop?.title.orEmpty(),
        subtitle = hop?.summary(context),
        model = model,
        session = session,
        transfers = transfers,
        onBack = onBack,
        openClip = openClip,
        showKept = true,
        highlights = HighlightsAction.Keep,
        sharedKey = "event-$hopId",
    ) {
        Icon(painterResource(R.drawable.ic_movie), null, Modifier.size(48.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
        Text(
            stringResource(R.string.event_empty_title),
            style = MaterialTheme.typography.titleLarge,
            modifier = Modifier.padding(top = 16.dp),
        )
        Text(
            stringResource(R.string.event_empty_message),
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            textAlign = TextAlign.Center,
            modifier = Modifier.padding(top = 8.dp),
        )
    }
}

/** Who sent a clip, with a mark when they were signed in. */
@Composable
fun ContributorLabel(clip: Clip, modifier: Modifier = Modifier, color: Color = Color.White) {
    Row(modifier, verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(3.dp)) {
        if (clip.contributorVerified) {
            Icon(
                painterResource(R.drawable.ic_verified_filled),
                contentDescription = stringResource(R.string.clip_signed_in),
                tint = color,
                modifier = Modifier.size(14.dp),
            )
        }
        Text(
            clip.contributorName ?: stringResource(R.string.someone),
            style = MaterialTheme.typography.labelMedium,
            color = color,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}
