package org.evsyukov.lists.screenshots

import org.evsyukov.lists.RowMetaKind
import org.evsyukov.lists.rowMetaLabel
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(application = ScreenshotApp::class, sdk = [35], qualifiers = "en")
class RowMetadataLabelTest {
    private fun labels(today: String) = listOf(
        rowMetaLabel(RowMetaKind.Start, today),
        rowMetaLabel(RowMetaKind.Completed, today),
        rowMetaLabel(RowMetaKind.Closed, today),
    )

    @Test
    fun r167_english_row_labels_distinguish_completion_from_closure() {
        assertEquals(listOf("Start: Today", "Completed: Today", "Closed: Today"), labels("Today"))
    }

    @Test
    @Config(qualifiers = "ru")
    fun r167_russian_row_labels_distinguish_completion_from_closure() {
        assertEquals(listOf("Начало: Сегодня", "Выполнено: Сегодня", "Закрыто: Сегодня"), labels("Сегодня"))
    }

    @Test
    @Config(qualifiers = "zh-rCN")
    fun r167_chinese_row_labels_distinguish_completion_from_closure() {
        assertEquals(listOf("开始：今天", "已完成：今天", "已关闭：今天"), labels("今天"))
    }
}
