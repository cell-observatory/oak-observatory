package com.cellobservatory.observatory.core

import com.intellij.util.concurrency.AppExecutorUtil
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

// Several minutes for a cold local build to finish, with bounded lifetime for a stalled process.
internal const val CLI_READ_HARD_TIMEOUT_MS = 10 * 60_000L
internal val cliReadDeadlines get() = AppExecutorUtil.getAppScheduledExecutorService()

internal fun Process.killCli() {
    // On Windows the Process can be cmd.exe, with the actual CLI underneath it.
    runCatching { descendants().use { children -> children.forEach { it.destroyForcibly() } } }
    // Signal through the handle so a stalled stream cannot block the timer thread on close.
    toHandle().destroyForcibly()
}

/** Local read-only CLI calls can finish writing their caches after the panel has stopped waiting. */
internal class CliReadDeadline(private val hardTimeoutMs: Long = CLI_READ_HARD_TIMEOUT_MS) {
    private data class Read(
        val process: Process,
        val deadline: Long,
        val result: CompletableFuture<ObservatoryCli.CliResult?>,
    )

    private val reads = mutableMapOf<List<String?>, Read>()

    fun run(key: List<String?>, timeoutMs: Int, start: () -> Process): ObservatoryCli.CliResult {
        val read = synchronized(reads) {
            reads[key]?.takeIf { it.process.isAlive } ?: launch(key, timeoutMs, start)
        }
        val answer = try {
            read.result.get((read.deadline - System.nanoTime()).coerceAtLeast(0), TimeUnit.NANOSECONDS)
        } catch (_: TimeoutException) {
            null
        }
        return answer ?: ObservatoryCli.CliResult(-1, "", "oak timed out after ${timeoutMs}ms")
    }

    private fun launch(key: List<String?>, timeoutMs: Int, start: () -> Process): Read {
        val process = start()
        val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMs.toLong())
        val hard = cliReadDeadlines.schedule({ if (process.isAlive) process.killCli() }, hardTimeoutMs, TimeUnit.MILLISECONDS)
        val exit = process.onExit()
        exit.thenRun { hard.cancel(false) }
        val out = drain(process.inputStream, deadline)
        val err = drain(process.errorStream, deadline)
        val result = exit.thenCombine(out) { ended, stdout -> ended.exitValue() to stdout }
            .thenCombine(err) { (code, stdout), stderr ->
                if (System.nanoTime() < deadline) ObservatoryCli.CliResult(code, stdout, stderr) else null
            }
        val read = Read(process, deadline, result)
        reads[key] = read
        result.whenComplete { _, _ -> synchronized(reads) { if (reads[key] === read) reads.remove(key) } }
        return read
    }

    private fun drain(stream: java.io.InputStream, deadline: Long): CompletableFuture<String> {
        val done = CompletableFuture<String>()
        Thread({
            try {
                stream.bufferedReader(Charsets.UTF_8).use { reader ->
                    val text = StringBuilder()
                    val buffer = CharArray(8192)
                    while (true) {
                        val n = reader.read(buffer)
                        if (n < 0) break
                        if (System.nanoTime() < deadline) text.append(buffer, 0, n) else text.setLength(0)
                    }
                    done.complete(text.toString())
                }
            } catch (e: Exception) {
                done.completeExceptionally(e)
            }
        }, "oak-cli-read").apply { isDaemon = true }.start()
        return done
    }
}
