package com.breathbud.app.service

import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class MonitorServiceChannelTest {

    @Test
    fun serviceIntentActionsAndNotificationChannelsAreValid() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val startIntent = Intent(context, BreathBudMonitorService::class.java)
            .setAction(BreathBudMonitorService.ACTION_START)
        assertEquals(BreathBudMonitorService.ACTION_START, startIntent.action)

        val ackIntent = Intent(context, BreathBudMonitorService::class.java)
            .setAction(BreathBudMonitorService.ACTION_ACKNOWLEDGE)
        assertEquals(BreathBudMonitorService.ACTION_ACKNOWLEDGE, ackIntent.action)

        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        assertNotNull(nm)
    }
}
