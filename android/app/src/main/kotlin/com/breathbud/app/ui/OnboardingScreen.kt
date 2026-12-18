package com.breathbud.app.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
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
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import com.breathbud.app.model.AgeProfile
import com.breathbud.app.state.AppSettings
import com.breathbud.app.ui.components.BbCard
import com.breathbud.app.ui.components.GhostAction
import com.breathbud.app.ui.components.PrimaryAction
import com.breathbud.app.ui.components.SectionLabel
import com.breathbud.app.ui.theme.Bb
import com.breathbud.app.ui.theme.BbShapes
import com.breathbud.app.ui.theme.BbType

/**
 * DESIGN §6.1. Three steps, one primary action each. The pairing code is generated
 * with the platform CSPRNG before this screen; onboarding only collects the profile,
 * the optional caregiver phone and an explicit consent line.
 */
@Composable
fun OnboardingScreen(
    initial: AppSettings,
    onOpenBatterySettings: () -> Unit,
    onComplete: (AppSettings) -> Unit,
    smsAvailable: Boolean = false,
    smsPermissionGranted: Boolean = false,
    onRequestSmsPermission: () -> Unit = {},
) {
    var step by remember { mutableIntStateOf(0) }
    var draft by remember { mutableStateOf(initial) }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(Bb.Surface)
            .systemBarsPadding()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp, vertical = 18.dp),
    ) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            SectionLabel("Set up · ${step + 1} of 3")
            Text(
                when (step) {
                    0 -> "PROFILE"
                    1 -> "PAIRING"
                    else -> "PLACEMENT"
                },
                style = BbType.Micro,
                color = Bb.Muted,
            )
        }
        Spacer(Modifier.height(12.dp))

        when (step) {
            0 -> ProfileStep(draft) { draft = it }
            1 -> PairingStep(
                settings = draft,
                smsAvailable = smsAvailable,
                smsPermissionGranted = smsPermissionGranted,
                onRequestSmsPermission = onRequestSmsPermission,
            ) { draft = it }
            else -> PlacementStep(draft, onOpenBatterySettings) { draft = it }
        }

        Spacer(Modifier.height(24.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            if (step > 0) {
                GhostAction("Back", { step -= 1 }, modifier = Modifier.weight(1f))
            }
            PrimaryAction(
                text = if (step == 2) "Start the night" else "Continue",
                enabled = step < 2 || draft.disclaimerAccepted,
                onClick = {
                    if (step < 2) step += 1 else onComplete(draft.copy(onboarded = true))
                },
                modifier = Modifier.weight(2f),
            )
        }
        Spacer(Modifier.height(16.dp))
        Text(
            if (draft.hearEndpoint.isNotBlank() && draft.hearConsent) {
                "Audio is never stored. BreathBud keeps a two-second clip in RAM only while it checks a cough or wheeze. With consent, 2 s anomaly clips go to the configured HeAR endpoint; no other audio leaves the phone."
            } else {
                "Audio is never stored. BreathBud keeps a two-second clip in RAM only while it checks a cough or wheeze."
            },
            style = MaterialTheme.typography.bodySmall,
            color = Bb.Muted,
        )
    }
}

@Composable
private fun ProfileStep(settings: AppSettings, onChange: (AppSettings) -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
        BbCard {
            Column {
                SectionLabel("Age band")
                Spacer(Modifier.height(10.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    AgeProfile.entries.forEach { age ->
                        val selected = settings.ageProfile == age
                        GhostAction(
                            text = when (age) {
                                AgeProfile.ADULT -> "Adult"
                                AgeProfile.CHILD -> "Child"
                                AgeProfile.INFANT -> "Infant"
                            },
                            onClick = { onChange(settings.copy(ageProfile = age)) },
                            tint = if (selected) Bb.Accent else Bb.Text,
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
                Spacer(Modifier.height(6.dp))
                Text(
                    "Breath rates and apnea thresholds follow the selected band.",
                    style = BbType.Micro,
                    color = Bb.Muted,
                )
            }
        }
        BbCard {
            Column {
                SectionLabel("Equipment")
                Spacer(Modifier.height(6.dp))
                ToggleRow("CPAP in use", "The passive runner ignores mask-leak hiss.", settings.cpap) {
                    onChange(settings.copy(cpap = it))
                }
                ToggleRow("Hearing aid", "Escalation uses the phone speaker and alarm stream.", settings.hearingAid) {
                    onChange(settings.copy(hearingAid = it))
                }
                ToggleRow("White noise in the room", "Keeps the 16 kHz YAMNet gate honest.", settings.whiteNoise) {
                    onChange(settings.copy(whiteNoise = it))
                }
                ToggleRow("Demo ladder", "30 s cascade becomes 10 s. Use only for a walkthrough.", settings.demo) {
                    onChange(settings.copy(demo = it))
                }
            }
        }
    }
}

@Composable
private fun PairingStep(
    settings: AppSettings,
    smsAvailable: Boolean = false,
    smsPermissionGranted: Boolean = false,
    onRequestSmsPermission: () -> Unit = {},
    onChange: (AppSettings) -> Unit,
) {
    Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
        BbCard {
            Column {
                SectionLabel("Capability pair code")
                Spacer(Modifier.height(8.dp))
                Text(settings.pairCode, style = BbType.ReadoutLarge, color = Bb.Accent)
                Spacer(Modifier.height(10.dp))
                Text(
                    "Anyone who has this code can watch vitals and acknowledge alerts. Share it only with the caregivers in this home.",
                    style = MaterialTheme.typography.bodySmall,
                    color = Bb.Muted,
                )
            }
        }
        BbCard {
            Column {
                SectionLabel("Caregivers")
                Spacer(Modifier.height(10.dp))
                BbField("Caregiver 1 phone (optional)", settings.caregiver1.phone) {
                    onChange(settings.copy(caregiver1 = settings.caregiver1.copy(phone = it)))
                }
                Spacer(Modifier.height(10.dp))
                BbField("Caregiver 2 phone (optional)", settings.caregiver2.phone) {
                    onChange(settings.copy(caregiver2 = settings.caregiver2.copy(phone = it)))
                }
                Spacer(Modifier.height(10.dp))
                BbField("Bedside address (optional)", settings.addressText) {
                    onChange(settings.copy(addressText = it))
                }
                Spacer(Modifier.height(10.dp))
                BbField("Patient phone (optional)", settings.patientPhone) {
                    onChange(settings.copy(patientPhone = it))
                }
                Spacer(Modifier.height(8.dp))
                Text(
                    "SMS is a fallback only. It needs the optional permission and a SIM card.",
                    style = BbType.Micro,
                    color = Bb.Muted,
                )
                if (smsAvailable && !smsPermissionGranted &&
                    (settings.caregiver1.phone.isNotBlank() || settings.caregiver2.phone.isNotBlank())
                ) {
                    Spacer(Modifier.height(10.dp))
                    GhostAction(
                        text = "Enable Offline SMS Fallback",
                        onClick = onRequestSmsPermission,
                        tint = Bb.Accent,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            }
        }
    }
}

@Composable
private fun PlacementStep(
    settings: AppSettings,
    onOpenBatterySettings: () -> Unit,
    onChange: (AppSettings) -> Unit,
) {
    Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
        BbCard {
            Column {
                SectionLabel("Placement")
                Spacer(Modifier.height(8.dp))
                Text(
                    "Place the phone 40–100 cm from the sleeper, speaker and microphone clear, screen up or on a stand. Plug it in and turn the screen off.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = Bb.Text,
                )
                Spacer(Modifier.height(12.dp))
                Text(
                    "A 3-second sweep picks the sonar band, then a 500 ms listen-before-talk check confirms the room is quiet enough.",
                    style = MaterialTheme.typography.bodySmall,
                    color = Bb.Muted,
                )
            }
        }
        BbCard {
            Column {
                SectionLabel("Battery")
                Spacer(Modifier.height(8.dp))
                Text(
                    "Android may kill a long-running monitor. Exempt BreathBud from battery optimisation, then return here.",
                    style = MaterialTheme.typography.bodySmall,
                    color = Bb.Muted,
                )
                Spacer(Modifier.height(10.dp))
                GhostAction("Open battery settings", onOpenBatterySettings, modifier = Modifier.fillMaxWidth())
            }
        }
        BbCard {
            Column {
                SectionLabel("Consent")
                Spacer(Modifier.height(8.dp))
                Text(
                    "BreathBud is a safety aid, not a diagnostic device. It can miss an event or raise a false alarm. It does not call emergency services. If the person is unresponsive, call local emergency services.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = Bb.Text,
                )
                Spacer(Modifier.height(10.dp))
                ToggleRow(
                    "I understand",
                    "No audio is recorded or stored; 0 bytes audio saved.",
                    settings.disclaimerAccepted,
                ) { onChange(settings.copy(disclaimerAccepted = it)) }
            }
        }
    }
}

@Composable
private fun ToggleRow(label: String, hint: String, checked: Boolean, onChange: (Boolean) -> Unit) {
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
private fun BbField(label: String, value: String, onChange: (String) -> Unit) {
    OutlinedTextField(
        value = value,
        onValueChange = onChange,
        label = { Text(label, style = BbType.Micro) },
        singleLine = true,
        keyboardOptions = androidx.compose.foundation.text.KeyboardOptions(
            keyboardType = if (label.contains("phone", ignoreCase = true)) {
                KeyboardType.Phone
            } else {
                KeyboardType.Text
            },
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

@Composable
private fun Chip(label: String, selected: Boolean, onClick: () -> Unit) {
    val color = if (selected) Bb.Accent else Bb.Muted
    Column(
        modifier = Modifier
            .background(if (selected) Bb.Accent.copy(alpha = 0.08f) else Color.Transparent, BbShapes.Button)
            .border(1.dp, if (selected) Bb.Accent else Bb.Line, BbShapes.Button)
            .clickable(onClick = onClick)
            .padding(horizontal = 14.dp, vertical = 10.dp),
    ) {
        Text(label, style = MaterialTheme.typography.labelLarge, color = color)
    }
}
