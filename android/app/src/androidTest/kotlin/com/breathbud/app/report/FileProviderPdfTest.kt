package com.breathbud.app.report

import android.content.Intent
import android.net.Uri
import androidx.core.content.FileProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.breathbud.app.BuildConfig
import com.breathbud.app.cloud.OvernightSummary
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class FileProviderPdfTest {

    @Test
    fun generatesReadablePdfAndFileProviderUri() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val now = System.currentTimeMillis()
        val summary = OvernightSummary(
            startedAtMs = now - 8 * 3600_000L,
            endedAtMs = now,
            bpmMin = 11.2f,
            bpmAvg = 14.5f,
            bpmMax = 18.8f,
            apneaCount = 0,
            osaCount = 0,
            coughCount = 1,
            wheezeCount = 0,
            bedExits = 1,
            avgSqi = 88.0f,
        )

        val file = MorningPdfGenerator.generate(
            context = context,
            summary = summary,
            shareToken = "test-share-token",
            pairCode = "TEST-1234",
        )
        assertTrue("PDF file should exist", file.exists())
        assertTrue("PDF file should be non-empty", file.length() > 100L)

        val uri: Uri = FileProvider.getUriForFile(
            context,
            "${BuildConfig.APPLICATION_ID}.fileprovider",
            file,
        )
        assertEquals("content", uri.scheme)

        context.contentResolver.openInputStream(uri).use { stream ->
            assertNotNull("ContentResolver should open FileProvider URI", stream)
            val header = ByteArray(4)
            val read = stream!!.read(header)
            assertEquals(4, read)
            assertEquals("%PDF", String(header, Charsets.US_ASCII))
        }

        val shareIntent = MorningPdfGenerator.shareIntent(context, file)
        assertEquals(Intent.ACTION_CHOOSER, shareIntent.action)
    }
}
