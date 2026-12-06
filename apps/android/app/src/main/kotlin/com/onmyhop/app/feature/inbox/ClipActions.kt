package com.onmyhop.app.feature.inbox

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularWavyProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FloatingToolbarDefaults
import androidx.compose.material3.HorizontalFloatingToolbar
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.IconToggleButton
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.SheetValue
import androidx.compose.material3.rememberBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.unit.dp
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.content.res.Resources
import android.net.Uri
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.onmyhop.app.R
import com.onmyhop.app.core.ApiError
import com.onmyhop.app.core.Clip
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import com.onmyhop.app.design.BigButton

/**
 * What can be done with the clip on screen: keep it in Highlights (where
 * [onKeep] is given), save it, share it, and more.
 */
@Composable
fun ClipToolbar(
    clip: Clip,
    transfer: ClipTransfers.Transfer?,
    onKeep: (() -> Unit)?,
    keeping: Boolean,
    onSave: () -> Unit,
    onShare: () -> Unit,
    onReport: () -> Unit,
    onBlock: () -> Unit,
    onDelete: () -> Unit,
    modifier: Modifier = Modifier,
) {
    var menu by remember { mutableStateOf(false) }
    val busy = transfer?.isBusy == true
    val mine = transfer?.takeIf { it.isOnly(clip.id) }
    val sender = clip.contributorName ?: stringResource(R.string.someone)
    HorizontalFloatingToolbar(
        expanded = true,
        modifier = modifier.navigationBarsPadding().padding(bottom = 16.dp),
        colors = FloatingToolbarDefaults.standardFloatingToolbarColors(),
    ) {
        if (onKeep != null) KeepButton(kept = clip.kept, enabled = !keeping, onClick = onKeep)
        TransferButton(
            kind = ClipTransfers.Kind.Save,
            transfer = mine,
            icon = R.drawable.ic_download,
            label = R.string.clip_save,
            enabled = !busy,
            onClick = onSave,
        )
        TransferButton(
            kind = ClipTransfers.Kind.Share,
            transfer = mine,
            icon = R.drawable.ic_share,
            label = R.string.share,
            enabled = !busy,
            onClick = onShare,
        )
        Box {
            IconButton(onClick = { menu = true }) {
                Icon(painterResource(R.drawable.ic_more_vert), stringResource(R.string.more))
            }
            DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                DropdownMenuItem(
                    text = { Text(stringResource(R.string.clip_report)) },
                    leadingIcon = { Icon(painterResource(R.drawable.ic_flag), null) },
                    onClick = {
                        menu = false
                        onReport()
                    },
                )
                DropdownMenuItem(
                    text = { Text(stringResource(R.string.clip_block, sender)) },
                    leadingIcon = { Icon(painterResource(R.drawable.ic_block), null) },
                    onClick = {
                        menu = false
                        onBlock()
                    },
                )
                DropdownMenuItem(
                    text = { Text(stringResource(R.string.clip_delete), color = MaterialTheme.colorScheme.error) },
                    leadingIcon = { Icon(painterResource(R.drawable.ic_delete), null, tint = MaterialTheme.colorScheme.error) },
                    onClick = {
                        menu = false
                        onDelete()
                    },
                )
            }
        }
    }
}

/**
 * The star that keeps a clip in Highlights, or takes it out: a toggle, so
 * its name stays "Keep in Highlights" and its state says whether it's kept.
 */
@Composable
private fun KeepButton(kept: Boolean, enabled: Boolean, onClick: () -> Unit) {
    IconToggleButton(checked = kept, onCheckedChange = { onClick() }, enabled = enabled) {
        Icon(
            painterResource(if (kept) R.drawable.ic_star_filled else R.drawable.ic_star),
            contentDescription = stringResource(R.string.highlights_keep),
        )
    }
}

/**
 * What can be done with the clips chosen in a grid: keep them in Highlights
 * or take them out (where [highlights] says which), save, share or delete
 * them.
 */
@Composable
fun SelectionToolbar(
    count: Int,
    transfer: ClipTransfers.Transfer?,
    highlights: HighlightsAction?,
    busy: Boolean,
    onHighlights: () -> Unit,
    onSave: () -> Unit,
    onShare: () -> Unit,
    onDelete: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val enabled = count > 0 && !busy && transfer?.isBusy != true
    // Progress for a save or share of several clips; one clip's shows in its viewer.
    val shown = transfer?.takeIf { it.clipIds.size > 1 || it.isBusy }
    HorizontalFloatingToolbar(
        expanded = true,
        modifier = modifier,
        colors = FloatingToolbarDefaults.standardFloatingToolbarColors(),
    ) {
        when (highlights) {
            HighlightsAction.Keep -> IconButton(onClick = onHighlights, enabled = enabled) {
                Icon(painterResource(R.drawable.ic_star), stringResource(R.string.highlights_keep))
            }
            HighlightsAction.Remove -> IconButton(onClick = onHighlights, enabled = enabled) {
                Icon(painterResource(R.drawable.ic_star_filled), stringResource(R.string.highlights_remove))
            }
            null -> {}
        }
        TransferButton(
            kind = ClipTransfers.Kind.Save,
            transfer = shown,
            icon = R.drawable.ic_download,
            label = R.string.clip_save,
            enabled = enabled,
            onClick = onSave,
        )
        TransferButton(
            kind = ClipTransfers.Kind.Share,
            transfer = shown,
            icon = R.drawable.ic_share,
            label = R.string.share,
            enabled = enabled,
            onClick = onShare,
        )
        IconButton(onClick = onDelete, enabled = enabled) {
            Icon(
                painterResource(R.drawable.ic_delete),
                stringResource(R.string.delete),
                tint = if (enabled) MaterialTheme.colorScheme.error else LocalContentColor.current,
            )
        }
    }
}

/** What a selection can do with Highlights: keep its clips, or (in Highlights) take them out. */
enum class HighlightsAction { Keep, Remove }

/** Save or Share, showing its download's progress while it runs. */
@Composable
private fun TransferButton(
    kind: ClipTransfers.Kind,
    transfer: ClipTransfers.Transfer?,
    icon: Int,
    label: Int,
    enabled: Boolean,
    onClick: () -> Unit,
) {
    val phase = transfer?.takeIf { it.kind == kind }?.phase
    IconButton(onClick = onClick, enabled = enabled) {
        when (phase) {
            is ClipTransfers.Phase.Downloading -> {
                val fraction = phase.fraction
                if (fraction != null) {
                    CircularWavyProgressIndicator(progress = { fraction }, modifier = Modifier.size(28.dp))
                } else {
                    CircularWavyProgressIndicator(modifier = Modifier.size(28.dp))
                }
            }
            is ClipTransfers.Phase.Done -> Icon(painterResource(R.drawable.ic_check), stringResource(label))
            else -> Icon(painterResource(icon), stringResource(label))
        }
    }
}

/** Deleting is for good: asks first. */
@Composable
fun ConfirmDeleteDialog(onConfirm: () -> Unit, onDismiss: () -> Unit, count: Int = 1) {
    AlertDialog(
        onDismissRequest = onDismiss,
        icon = { Icon(painterResource(R.drawable.ic_delete), null) },
        title = {
            Text(if (count == 1) stringResource(R.string.clip_delete_title) else pluralStringResource(R.plurals.clips_delete_title, count, count))
        },
        text = { Text(stringResource(if (count == 1) R.string.clip_delete_message else R.string.clips_delete_message)) },
        confirmButton = {
            TextButton(onClick = onConfirm) { Text(stringResource(R.string.delete), color = MaterialTheme.colorScheme.error) }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text(stringResource(R.string.cancel)) } },
    )
}

/**
 * Highlights are Hop+'s, which Hop can't sell on Android yet: this only
 * says so, and where they stand once it's [ended].
 */
@Composable
fun HighlightsNeedPlusDialog(ended: Boolean, onDismiss: () -> Unit) {
    AlertDialog(
        onDismissRequest = onDismiss,
        icon = { Icon(painterResource(R.drawable.ic_star), null) },
        title = { Text(stringResource(if (ended) R.string.highlights_plus_ended else R.string.highlights_plus_title)) },
        text = { Text(stringResource(if (ended) R.string.highlights_ended_message else R.string.highlights_plus_message)) },
        confirmButton = { TextButton(onClick = onDismiss) { Text(stringResource(R.string.ok)) } },
    )
}

/**
 * Keeping clips in Highlights and taking them out, for the grids and the
 * viewer. It says how that went in [snackbar], or, without Hop+, why not.
 */
@Stable
class HighlightsKeeper internal constructor(
    private val model: InboxModel,
    private val snackbar: SnackbarHostState,
    private val resources: Resources,
    private val scope: CoroutineScope,
) {
    /** Explaining that Highlights need Hop+: whether it has ended, or null while not. */
    var needsPlus: Boolean? by mutableStateOf(null)

    /** Keeps the clips, or takes them out; true once Highlights changed. */
    suspend fun change(clips: List<Clip>, keep: Boolean): Boolean {
        val message = try {
            when (val outcome = model.changeHighlights(clips, keep)) {
                is InboxModel.HighlightsChange.Changed -> resources.getQuantityString(
                    if (keep) R.plurals.highlights_kept else R.plurals.highlights_removed,
                    outcome.clips,
                    outcome.clips,
                )
                is InboxModel.HighlightsChange.NeedsPlus -> {
                    needsPlus = outcome.ended
                    return false
                }
                InboxModel.HighlightsChange.Skipped -> return false
            }
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            say(resources.getString(if (error is ApiError) R.string.highlights_failed else R.string.offline))
            return false
        }
        say(message)
        return true
    }

    /** On its own, as a snackbar waits to be dismissed. */
    private fun say(message: String) {
        scope.launch { snackbar.showSnackbar(message) }
    }
}

@Composable
fun rememberHighlightsKeeper(model: InboxModel, snackbar: SnackbarHostState): HighlightsKeeper {
    val resources = LocalResources.current
    val scope = rememberCoroutineScope()
    val keeper = remember(model, snackbar, resources, scope) { HighlightsKeeper(model, snackbar, resources, scope) }
    keeper.needsPlus?.let { ended -> HighlightsNeedPlusDialog(ended, onDismiss = { keeper.needsPlus = null }) }
    return keeper
}

/**
 * Shows how a save or share ended: a share opens the share sheet, a save or
 * a failure says so. Whichever screen is showing when it ends shows it, once.
 */
@Composable
fun TransferResults(transfers: ClipTransfers, snackbar: SnackbarHostState, mimeOf: (String) -> String?) {
    val context = LocalContext.current
    val resources = LocalResources.current
    val scope = rememberCoroutineScope()
    val transfer by transfers.current.collectAsStateWithLifecycle()
    val offline = stringResource(R.string.offline)
    // The message runs on its own, since finishing the transfer restarts this effect.
    LaunchedEffect(transfer) {
        val done = transfer ?: return@LaunchedEffect
        if (done.isBusy || !transfers.finish(done)) return@LaunchedEffect
        when (val phase = done.phase) {
            is ClipTransfers.Phase.Done -> {
                if (phase.shared.isNotEmpty()) shareFiles(context, phase.shared, done.clipIds.map(mimeOf))
                if (done.kind == ClipTransfers.Kind.Save) {
                    val count = done.clipIds.size
                    val saved = if (count == 1) resources.getString(R.string.clip_saved) else resources.getQuantityString(R.plurals.clips_saved, count, count)
                    scope.launch { snackbar.showSnackbar(saved) }
                }
            }
            is ClipTransfers.Phase.Failed -> scope.launch { snackbar.showSnackbar(phase.message ?: offline) }
            is ClipTransfers.Phase.Downloading -> {}
        }
    }
}

/** Hands downloaded clips to the share sheet, readable by whichever app is picked. */
private fun shareFiles(context: Context, uris: List<Uri>, mimes: List<String?>) {
    val send = if (uris.size == 1) {
        Intent(Intent.ACTION_SEND).putExtra(Intent.EXTRA_STREAM, uris[0])
    } else {
        Intent(Intent.ACTION_SEND_MULTIPLE).putParcelableArrayListExtra(Intent.EXTRA_STREAM, ArrayList(uris))
    }
    send.setType(commonType(mimes)).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    send.clipData = ClipData.newRawUri(null, uris[0]).apply { uris.drop(1).forEach { addItem(ClipData.Item(it)) } }
    context.startActivity(Intent.createChooser(send, null).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION))
}

/** One type for the share sheet: the clips' own when they share one, else their family's (any video), else any. */
internal fun commonType(mimes: List<String?>): String {
    val known = mimes.filterNotNull()
    if (known.isEmpty() || known.size < mimes.size) return "*/*"
    known.distinct().singleOrNull()?.let { return it }
    val families = known.map { it.substringBefore('/') }.distinct()
    return families.singleOrNull()?.let { "$it/*" } ?: "*/*"
}

/** Blocking takes the sender's clips away and stops more: asks first. */
@Composable
fun ConfirmBlockDialog(sender: String, onConfirm: () -> Unit, onDismiss: () -> Unit) {
    AlertDialog(
        onDismissRequest = onDismiss,
        icon = { Icon(painterResource(R.drawable.ic_block), null) },
        title = { Text(stringResource(R.string.clip_block_title, sender)) },
        text = { Text(stringResource(R.string.block_explanation)) },
        confirmButton = {
            TextButton(onClick = onConfirm) { Text(stringResource(R.string.block), color = MaterialTheme.colorScheme.error) }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text(stringResource(R.string.cancel)) } },
    )
}

/**
 * Reporting a clip to Hop's team: what's wrong with it, anything else they
 * should know, and whether to block its sender too.
 */
@Composable
fun ReportSheet(
    clip: Clip,
    sending: Boolean,
    onSend: (reason: ReportReason, note: String, alsoBlock: Boolean) -> Unit,
    onDismiss: () -> Unit,
) {
    val sheet = rememberBottomSheetState(SheetValue.Hidden, enabledValues = setOf(SheetValue.Hidden, SheetValue.Expanded))
    var reason by rememberSaveable { mutableStateOf<ReportReason?>(null) }
    var note by rememberSaveable { mutableStateOf("") }
    var alsoBlock by rememberSaveable { mutableStateOf(false) }
    val sender = clip.contributorName ?: stringResource(R.string.someone)

    ModalBottomSheet(onDismissRequest = onDismiss, sheetState = sheet) {
        Column(
            Modifier.verticalScroll(rememberScrollState()).padding(horizontal = 24.dp).padding(bottom = 24.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(stringResource(R.string.report_title), style = MaterialTheme.typography.headlineSmallEmphasized)
            Text(
                stringResource(R.string.report_question),
                style = MaterialTheme.typography.titleSmall,
                color = MaterialTheme.colorScheme.primary,
                modifier = Modifier.padding(top = 8.dp),
            )
            Column(Modifier.selectableGroup()) {
                ReportReason.entries.forEach { option ->
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .selectable(selected = reason == option, role = Role.RadioButton, onClick = { reason = option })
                            .padding(vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(16.dp),
                    ) {
                        RadioButton(selected = reason == option, onClick = null)
                        Text(stringResource(option.label), style = MaterialTheme.typography.bodyLarge)
                    }
                }
            }
            OutlinedTextField(
                value = note,
                onValueChange = { note = it.take(500) },
                label = { Text(stringResource(R.string.report_note)) },
                modifier = Modifier.fillMaxWidth(),
                minLines = 2,
                keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
            )
            Text(
                stringResource(R.string.report_footnote),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Row(
                Modifier
                    .fillMaxWidth()
                    .toggleable(value = alsoBlock, role = Role.Switch, onValueChange = { alsoBlock = it })
                    .padding(top = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(Modifier.weight(1f)) {
                    Text(stringResource(R.string.clip_block, sender), style = MaterialTheme.typography.bodyLarge)
                    Text(
                        stringResource(R.string.block_explanation),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                Switch(checked = alsoBlock, onCheckedChange = null, modifier = Modifier.padding(start = 16.dp))
            }
            BigButton(
                text = stringResource(R.string.report_send),
                onClick = { reason?.let { onSend(it, note, alsoBlock) } },
                enabled = reason != null,
                working = sending,
                modifier = Modifier.padding(top = 16.dp),
            )
        }
    }
}
