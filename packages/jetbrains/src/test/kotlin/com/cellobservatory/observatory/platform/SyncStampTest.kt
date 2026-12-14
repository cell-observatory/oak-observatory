package com.cellobservatory.observatory.platform

import com.cellobservatory.observatory.core.ClaudePaths
import com.cellobservatory.observatory.settings.ObservatorySettings
import com.cellobservatory.observatory.ui.SyncOps
import com.intellij.openapi.util.SystemInfo
import java.io.File
import java.nio.file.Files
import java.util.concurrent.TimeUnit

/**
 * oak sync's status is read again when one of its own files moves, prefs.json among them (it holds sync's settings). Since
 * 0.13.0 prefs.json is in `<config>/oak/`, or in `<config>/claude-observatory/` while only an OAK before 0.13.0's folder is
 * there: a change to either, wherever OAK keeps it, is a read.
 */
class SyncStampTest : ObservatoryPlatformTestCase() {
    private lateinit var cfg: File
    private lateinit var bin: File
    private var oldBin: String? = null

    override fun setUp() {
        super.setUp()
        cfg = Files.createTempDirectory("oak-stamp-cfg").toFile()
        bin = Files.createTempDirectory("oak-stamp-bin").toFile()
        ClaudePaths.configDirOverride = cfg.toPath()
        oldBin = ObservatorySettings.instance.state.observatoryBin
        ObservatorySettings.instance.state.observatoryBin = File(bin, "oak-stub").apply {
            writeText("#!/bin/sh\nprintf '%s\\n' \"\$*\" >> '${bin.path}/calls'\nprintf '{}'\n")
            setExecutable(true)
        }.path
    }

    override fun tearDown() {
        try {
            ObservatorySettings.instance.state.observatoryBin = oldBin
            ClaudePaths.configDirOverride = null
            SyncOps.view = null
            cfg.deleteRecursively()
            bin.deleteRecursively()
        } finally { super.tearDown() }
    }

    private fun reads() = File(bin, "calls").takeIf { it.exists() }?.readLines().orEmpty().count { it == "sync status --json" }
    private fun refresh(force: Boolean = false) = SyncOps.refresh(force).get(30, TimeUnit.SECONDS)

    private fun check(folder: String) {
        val prefs = File(cfg, "$folder/prefs.json").apply { parentFile.mkdirs(); writeText("{}") }
        refresh(force = true)
        val first = reads()
        refresh()
        assertEquals("nothing moved: no read", first, reads())
        prefs.writeText("""{"sync":{"auto":false}}""")
        refresh()
        assertEquals("$folder/prefs.json moved: a read", first + 1, reads())
    }

    fun testAChangeToOaksPrefsIsARead() {
        if (SystemInfo.isWindows) return // the stub oak is a POSIX script
        check("oak")
    }

    fun testAChangeToTheOldFoldersPrefsIsARead_WhileOnlyItIsThere() {
        if (SystemInfo.isWindows) return
        check("claude-observatory")
    }
}
