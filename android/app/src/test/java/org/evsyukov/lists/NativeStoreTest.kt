package org.evsyukov.lists

import android.app.Application
import android.database.sqlite.SQLiteDatabase
import org.json.JSONTokener
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.SQLiteMode
import java.io.File

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36], application = Application::class)
@SQLiteMode(SQLiteMode.Mode.NATIVE)
class NativeStoreTest {
    @get:Rule
    val temp = TemporaryFolder()

    @Test
    fun r167RenameIsReadableByRustAndRollsBackOnProjectionFailure() {
        val cli = System.getenv("LISTS_RUST_READER")
        assumeTrue("set LISTS_RUST_READER to the baseline lists example", cli != null)
        val directory = temp.newFolder()
        val file = File(directory, "lists.sqlite")

        fun lists(vararg args: String): String {
            val process = ProcessBuilder(checkNotNull(cli), directory.path, *args).redirectErrorStream(true).start()
            val output = process.inputStream.bufferedReader().use { it.readText() }
            assertEquals(output, 0, process.waitFor())
            return output.trimEnd('\n')
        }

        lists("add", "Keep this task")
        val id = lists("add", "Original title")
        val before = readRegister(file, id)
        val store = NativeStore(file)
        val title = "Задача \"🌿\""
        store.rename(id, "\u0085 $title\n", 1uL)
        assertEquals("inbox\t\tKeep this task\ninbox\t\t$title", lists("list"))
        val changed = readRegister(file, id)
        assertEquals(title, JSONTokener(changed.first).nextValue())
        assertTrue(changed.second > before.second)
        assertEquals(1, changed.third)

        SQLiteDatabase.openDatabase(file.path, null, SQLiteDatabase.ENABLE_WRITE_AHEAD_LOGGING).use {
            it.execSQL("CREATE TRIGGER no_title BEFORE UPDATE OF title ON tasks BEGIN SELECT RAISE(ABORT, 'projection refused'); END")
        }
        val error = runCatching { store.rename(id, "Must not be stored", 1uL) }.exceptionOrNull()
        assertTrue("expected projection refusal, got $error", error?.message?.contains("projection refused") == true)
        assertEquals(changed, readRegister(file, id))
        assertEquals("inbox\t\tKeep this task\ninbox\t\t$title", lists("list"))

        SQLiteDatabase.openDatabase(file.path, null, SQLiteDatabase.ENABLE_WRITE_AHEAD_LOGGING).use {
            it.execSQL("UPDATE meta SET value='999' WHERE key='schema_version'")
        }
        val wrongSchema = runCatching { store.rename(id, "Wrong schema", 1uL) }.exceptionOrNull()
        assertTrue(wrongSchema?.message?.startsWith("unsupported data schema") == true)
        assertTrue(wrongSchema?.message?.contains("schema_version=999") == true)
        assertEquals(changed, readRegister(file, id))
    }

    private fun readRegister(file: File, id: String): Triple<String, String, Int> =
        SQLiteDatabase.openDatabase(file.path, null, SQLiteDatabase.OPEN_READONLY).use { db ->
            db.rawQuery("SELECT value,stamp,dirty FROM fields WHERE kind='task' AND id=? AND field='title'", arrayOf(id)).use {
                check(it.moveToFirst())
                Triple(it.getString(0), it.getString(1), it.getInt(2))
            }
        }
}
