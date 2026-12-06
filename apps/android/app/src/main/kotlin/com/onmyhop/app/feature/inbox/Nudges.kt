package com.onmyhop.app.feature.inbox

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Card
import androidx.compose.material3.Button
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearWavyProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.onmyhop.app.R
import com.onmyhop.app.core.PlanStatus
import com.onmyhop.app.core.storageText
import com.onmyhop.app.push.Push
import com.onmyhop.app.push.rememberNotificationsPermission
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import kotlin.math.roundToInt

/** The day clips leave, as the athlete reads it: today, tomorrow, a date, or soon. */
sealed interface LeavingDay {
    data object Soon : LeavingDay
    data object Today : LeavingDay
    data object Tomorrow : LeavingDay
    data class On(val date: LocalDate) : LeavingDay

    companion object {
        /**
         * From the API's calendar date (YYYY-MM-DD) in the phone's calendar.
         * Clips stay until the day has ended everywhere, so a day already past
         * here is still today.
         */
        fun of(on: String, today: LocalDate): LeavingDay {
            val day = runCatching { LocalDate.parse(on) }.getOrNull() ?: return Soon
            return when {
                !day.isAfter(today) -> Today
                day == today.plusDays(1) -> Tomorrow
                else -> On(day)
            }
        }
    }
}

/** "3 clips leave tomorrow", with the plurals for each kind of day: soon, today, tomorrow, and on a date. */
@Composable
private fun leavingTitle(on: String, count: Int, soon: Int, today: Int, tomorrow: Int, onDate: Int): String {
    return when (val day = LeavingDay.of(on, LocalDate.now(ZoneId.systemDefault()))) {
        LeavingDay.Soon -> pluralStringResource(soon, count, count)
        LeavingDay.Today -> pluralStringResource(today, count, count)
        LeavingDay.Tomorrow -> pluralStringResource(tomorrow, count, count)
        is LeavingDay.On -> pluralStringResource(onDate, count, count, day.date.format(DateTimeFormatter.ofLocalizedDate(FormatStyle.LONG)))
    }
}

/** Free-plan clips about to leave: how many, and the day. */
@Composable
fun ExpiryNudge(expiring: PlanStatus.Expiring) {
    val title = leavingTitle(
        expiring.on,
        expiring.clips,
        R.plurals.expiry_soon,
        R.plurals.expiry_today,
        R.plurals.expiry_tomorrow,
        R.plurals.expiry_on,
    )
    Nudge(icon = R.drawable.ic_hourglass_bottom, title = title, detail = stringResource(R.string.expiry_detail), warning = true)
}

/**
 * Hop+ has ended, and Highlights are left: they can't be changed now, and
 * they go some days after it ended, on the day the athlete's been told,
 * once they have. Nothing here sells Hop+, which Android can't yet.
 */
@Composable
fun HighlightsNudge(plan: PlanStatus) {
    val expiring = plan.expiring
    val leaving = expiring?.highlights ?: 0
    if (expiring != null && leaving > 0) {
        val title = leavingTitle(
            expiring.on,
            leaving,
            R.plurals.highlights_leave_soon,
            R.plurals.highlights_leave_today,
            R.plurals.highlights_leave_tomorrow,
            R.plurals.highlights_leave_on,
        )
        Nudge(icon = R.drawable.ic_hourglass_bottom, title = title, detail = stringResource(R.string.highlights_leave_detail), warning = true)
    } else {
        val days = plan.highlights?.graceDays ?: 15
        Nudge(
            icon = R.drawable.ic_star,
            title = stringResource(R.string.highlights_plus_ended),
            detail = pluralStringResource(R.plurals.highlights_grace, days, days),
            warning = false,
        )
    }
}

/**
 * Asks for notifications from the inbox rather than at launch: while they're
 * off here, until the card is put away. On the free plan they also warn
 * before clips leave.
 */
@Composable
fun NotificationsNudge(push: Push, isFree: Boolean) {
    val permission = rememberNotificationsPermission(push)
    val dismissed by push.askDismissed.collectAsStateWithLifecycle()
    if (!push.isAvailable || permission.allowed || dismissed) return
    Nudge(
        icon = R.drawable.ic_notifications,
        title = stringResource(R.string.push_ask_title),
        detail = stringResource(if (isFree) R.string.push_ask_detail_free else R.string.push_ask_detail),
        warning = false,
    ) {
        Row(Modifier.padding(top = 16.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Button(onClick = permission.ask) { Text(stringResource(R.string.push_ask_turn_on)) }
            TextButton(onClick = push::dismissAsk) { Text(stringResource(R.string.push_ask_not_now)) }
        }
    }
}

/** The free plan at 80% or more. */
@Composable
fun StorageNudge(plan: PlanStatus) {
    val title = if (plan.isFull) {
        stringResource(R.string.storage_full)
    } else {
        stringResource(R.string.storage_nearly_full, (plan.usedFraction * 100).roundToInt())
    }
    val detail = stringResource(
        if (plan.isFull) R.string.storage_full_detail else R.string.storage_nearly_full_detail,
        storageText(plan.storage.usedBytes),
        storageText(plan.storage.limitBytes),
    )
    Nudge(icon = R.drawable.ic_cloud, title = title, detail = detail, warning = plan.isFull) {
        LinearWavyProgressIndicator(
            progress = { plan.usedFraction.toFloat().coerceIn(0f, 1f) },
            modifier = Modifier.fillMaxWidth().padding(top = 12.dp),
        )
    }
}

@Composable
private fun Nudge(icon: Int, title: String, detail: String, warning: Boolean, extra: @Composable () -> Unit = {}) {
    val colors = if (warning) {
        CardDefaults.cardColors(
            containerColor = MaterialTheme.colorScheme.errorContainer,
            contentColor = MaterialTheme.colorScheme.onErrorContainer,
        )
    } else {
        CardDefaults.cardColors(
            containerColor = MaterialTheme.colorScheme.secondaryContainer,
            contentColor = MaterialTheme.colorScheme.onSecondaryContainer,
        )
    }
    Card(Modifier.fillMaxWidth(), shape = MaterialTheme.shapes.extraLarge, colors = colors) {
        Column(Modifier.padding(20.dp)) {
            Row(verticalAlignment = Alignment.Top, horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                Icon(painterResource(icon), contentDescription = null)
                Column {
                    Text(title, style = MaterialTheme.typography.titleMediumEmphasized)
                    Text(detail, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(top = 2.dp))
                }
            }
            extra()
        }
    }
}
