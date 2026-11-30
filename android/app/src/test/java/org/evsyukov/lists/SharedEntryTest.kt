package org.evsyukov.lists

import android.content.Intent
import android.net.Uri
import android.text.SpannableString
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
    fun shared_text_and_links_go_in_the_note() {
        for (note in listOf("Read this", "First line\nSecond line", "https://example.com")) {
            val intent = Intent(Intent.ACTION_SEND).setType("text/plain")
                .putExtra(Intent.EXTRA_TEXT, SpannableString(note))

            assertEquals(Shared(notes = note), activity.read(intent))
        }
    }

    @Test
    fun the_subject_and_caption_go_in_the_note_with_the_file_attached() {
        val intent = Intent(Intent.ACTION_SEND).setType("application/pdf").putExtra(Intent.EXTRA_STREAM, file)
            .putExtra(Intent.EXTRA_SUBJECT, "Monthly report")
            .putExtra(Intent.EXTRA_TEXT, "Check the totals")

        assertEquals(Shared(notes = "Monthly report\n\nCheck the totals", files = listOf(file)), activity.read(intent))
    }

    @Test
    fun multiple_files_can_carry_a_note() {
        val intent = Intent(Intent.ACTION_SEND_MULTIPLE).setType("image/*")
            .putParcelableArrayListExtra(Intent.EXTRA_STREAM, arrayListOf(file, image))
            .putCharSequenceArrayListExtra(Intent.EXTRA_TEXT, arrayListOf("First caption", "Second caption"))

        assertEquals(Shared(notes = "First caption\n\nSecond caption", files = listOf(file, image)), activity.read(intent))
    }

    @Test
    fun selected_text_goes_in_the_note() {
        val intent = Intent(Intent.ACTION_PROCESS_TEXT).setType("text/plain")
            .putExtra(Intent.EXTRA_PROCESS_TEXT, "Extract from the report")

        assertEquals(Shared(notes = "Extract from the report"), activity.read(intent))
    }
}
