// SPDX-License-Identifier: AGPL-3.0-only
package de.sparksystem.onyx.data

/**
 * What the colours and pictures of a profile look like. The API only names
 * them; each client draws them, and these are the same as on the website.
 */
private val COLOURS = mapOf(
    "amber" to 0xE6A85CL,
    "coral" to 0xE8785FL,
    "rose" to 0xDC7BA0L,
    "violet" to 0xA493E6L,
    "blue" to 0x74A8EAL,
    "teal" to 0x52B8AAL,
    "green" to 0x8DBD70L,
    "slate" to 0xA3ABB5L,
)

private val PICTURES = mapOf(
    "fox" to "🦊",
    "owl" to "🦉",
    "cat" to "🐱",
    "dog" to "🐶",
    "bear" to "🐻",
    "panda" to "🐼",
    "rabbit" to "🐰",
    "penguin" to "🐧",
    "rocket" to "🚀",
    "star" to "⭐",
    "moon" to "🌙",
    "popcorn" to "🍿",
    "ghost" to "👻",
    "robot" to "🤖",
    "crown" to "👑",
    "dragon" to "🐲",
)

/**
 * The colour of a profile as 0xRRGGBB, or null for one not known here: the
 * caller then uses the accent of the service. A "#rrggbb" is taken as it is.
 */
fun profileColour(name: String?): Long? {
    if (name == null) {
        return null
    }
    COLOURS[name]?.let { return it }
    return name.removePrefix("#").takeIf { it.length == 6 }?.toLongOrNull(16)
}

/** What is drawn on a profile: the picture it chose, or else the first letter of its name. */
fun profileFace(profile: Profile): String =
    profile.avatar?.let { PICTURES[it] }
        ?: profile.name.trim().codePoints().findFirst().let { first ->
            if (first.isPresent) String(Character.toChars(first.asInt)).uppercase() else "?"
        }
