// SPDX-License-Identifier: AGPL-3.0-only
package de.sparksystem.onyx.mobile

import android.app.Application
import coil.ImageLoader
import coil.ImageLoaderFactory
import de.sparksystem.onyx.Container
import de.sparksystem.onyx.data.ApiClient

/** What this app calls itself to the API, with its version. */
const val CLIENT = "android/${BuildConfig.VERSION_NAME}"

/** The phone app. It holds the one container everything else is built from. */
class OnyxApp : Application(), ImageLoaderFactory {
    lateinit var container: Container
        private set

    override fun onCreate() {
        super.onCreate()
        container = Container(this, client = CLIENT)
    }

    /** Pictures are fetched through the shared client, with the same rule about plain http://. */
    override fun newImageLoader(): ImageLoader =
        ImageLoader.Builder(this).okHttpClient(ApiClient.shared).build()
}
