package dev.codemap.ui

import com.intellij.openapi.application.EDT
import com.intellij.openapi.project.Project
import com.intellij.openapi.startup.ProjectActivity
import com.intellij.openapi.wm.ToolWindowManager
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/**
 * Development aid: with -Dcodemap.autoOpen=true (set by `gradlew runIde`), every project opens the
 * ReviewMap tool window, so the map builds without anyone clicking (for measuring on real projects).
 */
class DevAutoOpen : ProjectActivity {
    override suspend fun execute(project: Project) {
        if (System.getProperty("codemap.autoOpen") != "true") return
        withContext(Dispatchers.EDT) {
            ToolWindowManager.getInstance(project).getToolWindow("ReviewMap")?.show()
        }
    }
}
