package com.breathbud.app.alerts

import java.security.SecureRandom

/**
 * Pairing secrets, ported from `web/src/alerts/pairCode.ts`.
 *
 * The pair code is a capability token: it is generated from the platform CSPRNG
 * with uniform rejection sampling over the 64-character URL-safe alphabet. The
 * share token is separate and only grants read access to one night of scalars.
 */
object PairCode {
    const val LENGTH = 22
    const val SHARE_LENGTH = 32
    private const val ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
    private val RANDOM = SecureRandom()

    fun generate(): String = randomUrlSafe(LENGTH)

    fun generateShareToken(): String = randomUrlSafe(SHARE_LENGTH)

    fun isValid(value: String): Boolean =
        value.length in 22..64 && value.all { it.isLetterOrDigit() || it == '_' || it == '-' }

    fun randomUrlSafe(length: Int): String {
        require(length > 0) { "length must be positive" }
        val limit = (256 / ALPHABET.length) * ALPHABET.length
        val out = StringBuilder(length)
        val bytes = ByteArray(maxOf(32, length))
        while (out.length < length) {
            RANDOM.nextBytes(bytes)
            for (b in bytes) {
                if (out.length >= length) break
                val v = b.toInt() and 0xFF
                if (v < limit) out.append(ALPHABET[v % ALPHABET.length])
            }
        }
        return out.toString()
    }

    /** ntfy topics allow a smaller alphabet than pair codes; keep it deterministic. */
    fun ntfyTopicFor(pairCode: String): String {
        val cleaned = pairCode.replace(Regex("[^A-Za-z0-9_-]"), "").take(48)
        return "breathbud-${cleaned.ifBlank { "unpaired" }}"
    }
}
