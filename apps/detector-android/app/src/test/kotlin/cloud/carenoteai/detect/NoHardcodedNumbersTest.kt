package cloud.carenoteai.detect

import java.io.File
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 이슈 #96 완료 조건 8번: 감지 앱 코드에 타이머·임계값 숫자를 직접 적지 않는다(02 F-DEV-06).
 * 앱 코드(src/main/kotlin)의 숫자 상수를 찾습니다. 0과 1(처음·하나·끄고 켜기)만 허용하고,
 * 그 밖의 숫자는 그 줄에 `// 숫자 허용: 이유`를 적은 경우만 통과합니다(설정값이 아닌 계산, 예: 가운데 맞춤의 2).
 * 시간·임계값은 config/detection.yaml → 기본 설정 자원 또는 서버 설정에서 읽습니다.
 */
class NoHardcodedNumbersTest {
    private val numberLiteral = Regex("""(?<![\w.])(\d[\d_]*(\.\d+)?([eE][+-]?\d+)?[fFL]?)(?![\w.])""")
    private val allowed = setOf("0", "1", "0f", "1f", "0L", "1L", "0.0", "1.0", "0.0f", "1.0f")
    private val allowMarker = "// 숫자 허용:"

    @Test
    fun `앱 코드에 허용하지 않은 숫자 상수가 없다`() {
        val sourceRoot = File("src/main/kotlin")
        assertTrue("앱 코드 폴더를 찾지 못함: ${sourceRoot.absolutePath}", sourceRoot.isDirectory)
        val violations = sourceRoot.walkTopDown().filter { it.isFile && it.extension == "kt" }.flatMap { file ->
            stripBlockComments(file.readText()).lines().mapIndexedNotNull { index, line ->
                if (line.contains(allowMarker)) return@mapIndexedNotNull null
                val code = stripStrings(line.substringBefore("//"))
                val found = numberLiteral.findAll(code).map { it.groupValues[1] }.filterNot { it in allowed }.toList()
                if (found.isEmpty()) null else "${file.path}:${index + 1}: $found"
            }
        }.toList()
        assertTrue("숫자 상수를 설정으로 옮기세요:\n" + violations.joinToString("\n"), violations.isEmpty())
    }

    /** 줄 번호를 지키려고 주석 안의 줄바꿈은 남깁니다. */
    private fun stripBlockComments(text: String): String =
        Regex("""/\*.*?\*/""", RegexOption.DOT_MATCHES_ALL).replace(text) { match -> "\n".repeat(match.value.count { it == '\n' }) }

    private fun stripStrings(line: String): String = Regex(""""(\\.|[^"\\])*"""").replace(line, "\"\"")
}
