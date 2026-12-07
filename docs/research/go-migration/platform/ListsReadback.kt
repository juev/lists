package org.evsyukov.lists.wasmprobe

import android.content.Intent
import org.evsyukov.lists.ListsApp
import org.evsyukov.lists.MainActivity
import java.io.File

class ListsRunner : Runner() {
    override fun database(activity: Probe): File = File(activity.filesDir, "lists/lists.sqlite").also {
        check(it.isFile) { "Rust demo database was not staged before app startup" }
    }

    override fun verifyInApp(activity: Probe, id: String, title: String) {
        val store = (activity.application as ListsApp).store
        check(store.task(id).title == title) { "Lists app store did not read the WASM edit" }
        runOnMainSync { activity.startActivity(Intent(activity, MainActivity::class.java)) }
    }
}
