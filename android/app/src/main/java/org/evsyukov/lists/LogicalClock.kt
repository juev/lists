package org.evsyukov.lists

internal class LogicalClock(private val device: String, last: String = "") {
    private var millis = 0uL
    private var counter = 0u

    init {
        observe(last)
    }

    fun tick(now: ULong): String {
        when {
            now > millis -> {
                millis = now
                counter = 0u
            }
            counter == 0xffffu -> {
                millis++
                counter = 0u
            }
            else -> counter++
        }
        return "${millis.toString(16).padStart(12, '0')}-${counter.toString(16).padStart(4, '0')}-$device"
    }

    fun observe(stamp: String) {
        val parts = stamp.split('-', limit = 3)
        // Kotlin's radix parser accepts Unicode digits; Rust's only accepts ASCII.
        if (parts.size < 2 || parts[0].any { it.code > 127 } || parts[1].any { it.code > 127 }) return
        val seenMillis = parts[0].toULongOrNull(16) ?: return
        val seenCounter = parts[1].toUIntOrNull(16) ?: return
        if (seenMillis > millis || (seenMillis == millis && seenCounter > counter)) {
            millis = seenMillis
            counter = seenCounter
        }
    }

    companion object {
        // Network stamps must sort as plain strings; local clock restoration is more permissive.
        fun valid(stamp: String): Boolean =
            stamp.length == 30 &&
                stamp.indices.all { i ->
                    val char = stamp[i]
                    if (i == 12 || i == 17) char == '-' else char in '0'..'9' || char in 'a'..'f'
                }
    }
}
