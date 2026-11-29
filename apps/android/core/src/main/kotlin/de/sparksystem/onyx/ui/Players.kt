// SPDX-License-Identifier: AGPL-3.0-only
package de.sparksystem.onyx.ui

import android.content.Context
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import de.sparksystem.onyx.data.ApiClient

/**
 * A player that fetches through the shared client, so a stream is held to
 * the same rule as the API: plain http:// only on the viewer's own network.
 */
fun newPlayer(context: Context): ExoPlayer =
    ExoPlayer.Builder(context)
        .setMediaSourceFactory(
            DefaultMediaSourceFactory(context)
                .setDataSourceFactory(OkHttpDataSource.Factory(ApiClient.shared)),
        )
        .build()
