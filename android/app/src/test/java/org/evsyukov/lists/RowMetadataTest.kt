package org.evsyukov.lists

import org.junit.Assert.assertEquals
import org.junit.Test

class RowMetadataTest {
    private val label: (String) -> String = { "day of $it" }

    @Test
    fun r167_a_row_without_dates_reserves_no_metadata() {
        assertEquals(emptyList<RowMetaEntry>(), rowMetadataDates(null, null, wont = false, label = label))
    }

    @Test
    fun r167_the_effective_start_is_shown_even_with_a_due_date_elsewhere_in_the_row() {
        assertEquals(
            listOf(RowMetaEntry(RowMetaKind.Start, "day of 2026-12-22T09:15")),
            rowMetadataDates("2026-12-22T09:15", null, wont = false, label = label),
        )
    }

    @Test
    fun r167_a_completed_task_shows_only_the_day_of_done() {
        assertEquals(
            listOf(RowMetaEntry(RowMetaKind.Completed, "day of 2026-12-22")),
            rowMetadataDates(null, "2026-12-22T09:15", wont = false, label = label),
        )
    }

    @Test
    fun r167_a_record_of_a_repeat_uses_its_own_completion_day() {
        assertEquals(
            listOf(RowMetaEntry(RowMetaKind.Completed, "day of 2026-12-21")),
            rowMetadataDates("2026-12-22", "2026-12-21T18:30", wont = false, label = label).filter { it.kind != RowMetaKind.Start },
        )
    }

    @Test
    fun r167_wont_do_is_labelled_as_closed_not_completed() {
        assertEquals(
            listOf(RowMetaEntry(RowMetaKind.Closed, "day of 2026-12-22")),
            rowMetadataDates(null, "2026-12-22T09:15", wont = true, label = label),
        )
    }

    @Test
    fun r167_start_and_completion_keep_their_order() {
        assertEquals(
            listOf(
                RowMetaEntry(RowMetaKind.Start, "day of 2026-12-20"),
                RowMetaEntry(RowMetaKind.Completed, "day of 2026-12-22"),
            ),
            rowMetadataDates("2026-12-20", "2026-12-22T09:15", wont = false, label = label),
        )
    }
}
