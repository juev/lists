package org.evsyukov.lists

import android.content.Intent
import android.net.Uri
import org.evsyukov.lists.screenshots.ScreenshotApp
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** R166: the content that Share puts in the quick-entry card. */
@RunWith(RobolectricTestRunner::class)
@Config(application = ScreenshotApp::class, sdk = [35])
class SharedEntryTest {
    private val activity = Robolectric.buildActivity(QuickAddActivity::class.java).get()
    private val file = Uri.parse("content://files/report.pdf")
    private val image = Uri.parse("content://files/photo.png")

    @Test
    fun a_file_or_image_alone_leaves_the_title_empty() {
        for ((uri, type) in listOf(file to "application/pdf", image to "image/png")) {
            val intent = Intent(Intent.ACTION_SEND).setType(type).putExtra(Intent.EXTRA_STREAM, uri)

            assertEquals(Shared(files = listOf(uri)), activity.read(intent))
        }
    }

    @Test
    fun several_files_keep_all_attachments_and_leave_the_title_empty() {
        val intent = Intent(Intent.ACTION_SEND_MULTIPLE).setType("*/*")
            .putParcelableArrayListExtra(Intent.EXTRA_STREAM, arrayListOf(file, image))

        assertEquals(Shared(files = listOf(file, image)), activity.read(intent))
    }

    @Test
    fun shared_text_and_links_still_prefill_the_card() {
        val text = Intent(Intent.ACTION_SEND).setType("application/pdf").putExtra(Intent.EXTRA_STREAM, file)
            .putExtra(Intent.EXTRA_TEXT, "Review the report\nCheck the totals")
        val link = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, "https://example.com")

        assertEquals(Shared("Review the report", "Review the report\nCheck the totals", listOf(file)), activity.read(text))
        assertEquals(Shared("https://example.com"), activity.read(link))
    }
}
