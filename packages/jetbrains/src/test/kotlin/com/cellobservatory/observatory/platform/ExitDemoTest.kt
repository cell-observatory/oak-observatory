package com.cellobservatory.observatory.platform

import com.cellobservatory.observatory.core.ClaudePaths
import com.cellobservatory.observatory.settings.ObservatorySettings
import com.cellobservatory.observatory.ui.ReviewOps
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.vfs.LocalFileSystem
import com.intellij.testFramework.PlatformTestUtil
import java.io.File

/**
 * Exit Demo closes every editor open on a file it is about to remove, before the cleanup removes it: a tab saved after its
 * folder is gone writes the file back where nothing cleans it up. That covers the demo workspace and the demo's scratch
 * folder outside it (the scenario's report, the tour's saved trace), and nothing of the reader's own.
 */
class ExitDemoTest : ObservatoryPlatformTestCase() {

    fun testExitDemoClosesEditorsOnTheDemosFilesOnly() {
        val dir = java.nio.file.Files.createTempDirectory("oak-exit-demo").toFile()
        val settings = ObservatorySettings.instance.state
        val oldBin = settings.observatoryBin
        // The cleanup's CLI run answers as `demo --clean --json` does, and touches nothing.
        settings.observatoryBin = File(dir, "oak").apply {
            writeText("#!/bin/sh\necho '{}'\n")
            setExecutable(true)
        }.path
        val cfg = File(dir, "config")
        ClaudePaths.configDirOverride = cfg.toPath()
        try {
            val report = File(ClaudePaths.demoScratchRoot().toFile(), "demo-0123abcd/profile-report.md").apply {
                parentFile.mkdirs(); writeText("# Pipeline profile\n")
            }
            val base = File(project.basePath!!).apply { mkdirs() }
            val demoFile = File(base, "observatory-demo/src/features.py").apply { parentFile.mkdirs(); writeText("x = 1\n") }
            val own = File(base, "app.txt").apply { writeText("mine\n") }
            val fem = FileEditorManager.getInstance(project)
            for (f in listOf(report, demoFile, own)) fem.openFile(LocalFileSystem.getInstance().refreshAndFindFileByIoFile(f)!!, false)
            assertEquals(3, fem.openFiles.size)

            ReviewOps.exitDemo(project)
            PlatformTestUtil.dispatchAllEventsInIdeEventQueue()

            val open = fem.openFiles.map { it.path }
            assertFalse("the editor on the scenario's report in the scratch folder is closed: $open", report.path in open)
            assertFalse("the editor on the demo workspace's file is closed: $open", demoFile.path in open)
            assertTrue("the reader's own file stays open: $open", own.path in open)
        } finally {
            FileEditorManager.getInstance(project).openFiles.forEach { FileEditorManager.getInstance(project).closeFile(it) }
            ClaudePaths.configDirOverride = null
            settings.observatoryBin = oldBin
            dir.deleteRecursively()
        }
    }
}
