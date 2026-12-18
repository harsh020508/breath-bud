package com.breathbud.app.ui

import android.content.Intent
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import com.breathbud.app.escalation.NativeEscalationManager
import com.breathbud.app.model.AgeProfile
import com.breathbud.app.state.AppSettings
import com.breathbud.app.ui.components.BbCard
import com.breathbud.app.ui.components.GhostAction
import com.breathbud.app.ui.components.PrimaryAction
import com.breathbud.app.ui.components.SectionLabel
import com.breathbud.app.ui.components.ZeroBytesFooter
import com.breathbud.app.ui.theme.Bb
import com.breathbud.app.ui.theme.BbShapes
import com.breathbud.app.ui.theme.BbType
import kotlinx.coroutines.launch

/**
 * Post-onboarding Settings, Caregiver Pairing, SMS Fallback, and HeAR screen
 * (Fix B.2). Styled directly from `.stitch/DESIGN.md`.
 */
@Composable
fun SettingsScreen(
    initial: AppSettings,
    smsAvailable: Boolean,
    smsPermissionGranted: Boolean,
    onRequestSmsPermission: () -> Unit,
    onRotatePairCode: (AppSettings) -> AppSettings,
    onSave: (AppSettings) -> Unit,
    onBack: () -> Unit,
) {
    val context = LocalContext.current
    val clipboard = LocalClipboardManager.current
    val scope = rememberCoroutineScope()

    var draft by remember(initial) { mutableStateOf(initial) }
    var feedback by remember { mutableStateOf<String?>(null) }
    var testingAlert by remember { mutableStateOf(false) }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(Bb.Surface)
            .systemBarsPadding()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp, vertical = 18.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            SectionLabel("Settings & pairing")
            GhostAction("Back", onBack)
        }
        Spacer(Modifier.height(14.dp))

        // 1. Profile & Sentinel Mode
        BbCard {
            Column {
                SectionLabel("Profile & modes")
                Spacer(Modifier.height(10.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    AgeProfile.entries.forEach { age ->
                        val selected = draft.ageProfile == age
                        GhostAction(
                            text = when (age) {
                                AgeProfile.ADULT -> "Adult"
                                AgeProfile.CHILD -> "Child"
                                AgeProfile.INFANT -> "Infant"
                            },
                            onClick = { draft = draft.copy(ageProfile = age) },
                            tint = if (selected) Bb.Accent else Bb.Text,
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
                Spacer(Modifier.height(10.dp))
                SettingsToggle("CPAP in use", "Suppresses snore-dropout rule and watches 4–7.5 kHz leak hiss.", draft.cpap) {
                    draft = draft.copy(cpap = it)
                }
                SettingsToggle("Hearing aid", "Uses 6–16 kHz White Noise + loud alarm stream.", draft.hearingAid) {
                    draft = draft.copy(hearingAid = it)
                }
                SettingsToggle("White noise mode", "Forces 6–16 kHz Mode B emitter.", draft.whiteNoise) {
                    draft = draft.copy(whiteNoise = it)
                }
                SettingsToggle("Demo timing (10 s)", "Escalates at T+12/18/24 s and cascades in 10 s.", draft.demo) {
                    draft = draft.copy(demo = it)
                }
            }
        }
        Spacer(Modifier.height(14.dp))

        // 2. Pair code & Share
        BbCard {
            Column {
                SectionLabel("Capability pair code")
                Spacer(Modifier.height(8.dp))
                Text(draft.pairCode, style = BbType.ReadoutLarge, color = Bb.Accent)
                Spacer(Modifier.height(10.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    GhostAction(
                        text = "Copy code",
                        onClick = {
                            clipboard.setText(AnnotatedString(draft.pairCode))
                            feedback = "Pair code copied."
                        },
                        modifier = Modifier.weight(1f),
                    )
                    GhostAction(
                        text = "Share code",
                        onClick = {
                            val send = Intent(Intent.ACTION_SEND).apply {
                                type = "text/plain"
                                putExtra(Intent.EXTRA_TEXT, "BreathBud pair code: ${draft.pairCode}")
                            }
                            context.startActivity(Intent.createChooser(send, "Share pair code"))
                        },
                        modifier = Modifier.weight(1f),
                    )
                }
                Spacer(Modifier.height(8.dp))
                GhostAction(
                    text = "Rotate pair code",
                    onClick = {
                        draft = onRotatePairCode(draft)
                        feedback = "Pair code and derived ntfy topic rotated."
                    },
                    tint = Bb.SignalAmber,
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }
        Spacer(Modifier.height(14.dp))

        // 3. Caregivers & Offline SMS Fallback
        BbCard {
            Column {
                SectionLabel("Caregiver #1 (primary)")
                Spacer(Modifier.height(8.dp))
                SettingsField("Phone (SMS fallback)", draft.caregiver1.phone, isPhone = true) {
                    draft = draft.copy(caregiver1 = draft.caregiver1.copy(phone = it))
                }
                Spacer(Modifier.height(8.dp))
                SettingsField("ntfy.sh topic", draft.caregiver1.ntfyTopic) {
                    draft = draft.copy(caregiver1 = draft.caregiver1.copy(ntfyTopic = it))
                }
                Spacer(Modifier.height(8.dp))
                SettingsField("Telegram bot token (optional)", draft.caregiver1.telegramBotToken) {
                    draft = draft.copy(caregiver1 = draft.caregiver1.copy(telegramBotToken = it))
                }
                Spacer(Modifier.height(8.dp))
                SettingsField("Telegram chat ID (optional)", draft.caregiver1.telegramChatId) {
                    draft = draft.copy(caregiver1 = draft.caregiver1.copy(telegramChatId = it))
                }

                Spacer(Modifier.height(14.dp))
                SectionLabel("Caregiver #2 (30 s cascade)")
                Spacer(Modifier.height(8.dp))
                SettingsField("Phone (SMS fallback)", draft.caregiver2.phone, isPhone = true) {
                    draft = draft.copy(caregiver2 = draft.caregiver2.copy(phone = it))
                }
                Spacer(Modifier.height(8.dp))
                SettingsField("ntfy.sh topic (optional)", draft.caregiver2.ntfyTopic) {
                    draft = draft.copy(caregiver2 = draft.caregiver2.copy(ntfyTopic = it))
                }
                Spacer(Modifier.height(8.dp))
                SettingsField("Patient phone (optional)", draft.patientPhone, isPhone = true) {
                    draft = draft.copy(patientPhone = it)
                }
                Spacer(Modifier.height(8.dp))
                SettingsField("Bedside address (optional)", draft.addressText) {
                    draft = draft.copy(addressText = it)
                }

                if (smsAvailable && !smsPermissionGranted &&
                    (draft.caregiver1.phone.isNotBlank() || draft.caregiver2.phone.isNotBlank())
                ) {
                    Spacer(Modifier.height(10.dp))
                    GhostAction(
                        text = "Enable Offline SMS Fallback",
                        onClick = onRequestSmsPermission,
                        tint = Bb.Accent,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }

                Spacer(Modifier.height(10.dp))
                GhostAction(
                    text = if (testingAlert) "Sending test alert..." else "Send Test Alert",
                    enabled = !testingAlert,
                    onClick = {
                        testingAlert = true
                        scope.launch {
                            val status = NativeEscalationManager.sendTestNotification(
                                pairCode = draft.pairCode,
                                caregivers = listOf(draft.caregiver1, draft.caregiver2),
                                addressText = draft.addressText,
                                patientPhone = draft.patientPhone,
                            )
                            feedback = status
                            testingAlert = false
                        }
                    },
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }
        Spacer(Modifier.height(14.dp))

        // 4. Optional Google HeAR Endpoint (Explicit Opt-In)
        BbCard {
            Column {
                SectionLabel("Optional Google HeAR (Tier 2)")
                Spacer(Modifier.height(8.dp))
                SettingsField("HeAR endpoint URL (optional)", draft.hearEndpoint) {
                    draft = draft.copy(hearEndpoint = it)
                }
                Spacer(Modifier.height(8.dp))
                SettingsField("HeAR shared token (optional)", draft.hearToken) {
                    draft = draft.copy(hearToken = it)
                }
                Spacer(Modifier.height(8.dp))
                SettingsToggle(
                    "Allow 2 s anomaly upload to HeAR",
                    "Sends a 128 KB RAM clip at most once every 15 s only on local YAMNet wheeze/gasp/cough. No other audio leaves the phone.",
                    draft.hearConsent,
                ) {
                    draft = draft.copy(hearConsent = it)
                }
            }
        }

        if (feedback != null) {
            Spacer(Modifier.height(12.dp))
            Text(feedback!!, style = MaterialTheme.typography.bodySmall, color = Bb.Accent)
        }

        Spacer(Modifier.height(16.dp))
        PrimaryAction(
            text = "Save settings",
            onClick = {
                onSave(draft)
                feedback = "Settings saved. New session modes apply on next start or recalibration."
            },
        )
        Spacer(Modifier.height(12.dp))
        ZeroBytesFooter()
    }
}

@Composable
private fun SettingsToggle(label: String, hint: String, checked: Boolean, onChange: (Boolean) -> Unit) {
    Row(
        modifier = Modifier.fillMaxWidth().padding(vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Text(label, style = MaterialTheme.typography.bodyMedium, color = Bb.Text)
            Text(hint, style = BbType.Micro, color = Bb.Muted)
        }
        Switch(
            checked = checked,
            onCheckedChange = onChange,
            colors = SwitchDefaults.colors(
                checkedThumbColor = Bb.Accent,
                checkedTrackColor = Bb.Accent.copy(alpha = 0.25f),
                uncheckedThumbColor = Bb.ToggleThumb,
                uncheckedTrackColor = Bb.ToggleTrack,
                uncheckedBorderColor = Bb.Line,
            ),
        )
    }
}

@Composable
private fun SettingsField(
    label: String,
    value: String,
    isPhone: Boolean = false,
    onChange: (String) -> Unit,
) {
    OutlinedTextField(
        value = value,
        onValueChange = onChange,
        label = { Text(label, style = BbType.Micro) },
        singleLine = true,
        keyboardOptions = KeyboardOptions(
            keyboardType = if (isPhone) KeyboardType.Phone else KeyboardType.Text,
        ),
        shape = BbShapes.Input,
        colors = OutlinedTextFieldDefaults.colors(
            focusedTextColor = Bb.Text,
            unfocusedTextColor = Bb.Text,
            focusedBorderColor = Bb.Accent.copy(alpha = 0.45f),
            unfocusedBorderColor = Bb.Line,
            focusedLabelColor = Bb.Accent,
            unfocusedLabelColor = Bb.Muted,
            cursorColor = Bb.Accent,
            focusedContainerColor = Bb.Input,
            unfocusedContainerColor = Bb.Input,
        ),
        modifier = Modifier.fillMaxWidth(),
    )
}
