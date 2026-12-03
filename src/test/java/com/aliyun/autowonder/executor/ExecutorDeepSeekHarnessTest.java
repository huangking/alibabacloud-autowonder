package com.aliyun.autowonder.executor;

import com.aliyun.autowonder.branding.PlatformBrandingService;
import com.aliyun.autowonder.common.error.BizException;
import com.aliyun.autowonder.executor.dto.CreateExecutorRequest;
import com.aliyun.autowonder.executor.dto.ExecutorLaunchCommandVO;
import com.aliyun.autowonder.executor.dto.ExecutorLaunchConfigVO;
import com.aliyun.autowonder.executor.dto.UpdateExecutorLaunchConfigRequest;
import com.aliyun.autowonder.redis.RedisManager;
import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

class ExecutorDeepSeekHarnessTest {

    @Test
    void launchConfigSupportsDefaultAndCustomDeepSeekModelsWithoutContextWindow() {
        ExecutorDao dao = mock(ExecutorDao.class);
        ExecutorLaunchConfigService service = new ExecutorLaunchConfigService(
                dao, new ExecutorLaunchOptionsService(null));

        CreateExecutorRequest req = new CreateExecutorRequest();
        req.setClientKind("DEEPSEEK_HARNESS");
        req.setMemoryMode("platform");
        ExecutorLaunchConfigService.LaunchConfig created = service.resolveForCreate(1L, req);

        assertEquals("deepseek-v4-flash", created.model);
        assertEquals("medium", created.reasoningEffort);
        assertNull(created.contextWindow);
        assertEquals("platform", created.memoryMode);

        ExecutorDO row = new ExecutorDO();
        row.setId(42L);
        row.setTenantId(1L);
        row.setClientKind("DEEPSEEK_HARNESS");
        row.setConfigVersion(1);
        row.setLaunchConfig("{\"model\":\"deepseek-official/deepseek-v4-pro\",\"reasoningEffort\":\"high\",\"memoryMode\":\"platform\",\"maxConcurrentDispatches\":3}");
        when(dao.findById(42L)).thenReturn(row);

        ExecutorLaunchConfigService.LaunchConfig complete = service.requireCompleteConfig(42L, 1L);
        assertEquals("deepseek-official/deepseek-v4-pro", complete.model);
        assertEquals("high", complete.reasoningEffort);
        assertNull(complete.contextWindow);

        ExecutorLaunchConfigVO vo = service.readStoredConfig(42L, 1L);
        assertEquals("deepseek-official/deepseek-v4-pro", vo.getModel());
        assertEquals("high", vo.getReasoningEffort());
        assertNull(vo.getContextWindow());
    }

    @Test
    void launchCommandAndParserSupportDeepSeekHarness() {
        PlatformBrandingService branding = mock(PlatformBrandingService.class);
        when(branding.effectivePublicBaseUrl()).thenReturn("http://localhost:7001");
        when(branding.recommendedRuntimeVersion()).thenReturn("0.3.48");

        ExecutorLaunchCommandService service = new ExecutorLaunchCommandService(branding, null, null);
        ExecutorLaunchCommandVO vo = service.buildAt("exec_token_123", 10L, "DEEPSEEK_HARNESS",
                "platform", "deepseek-v4-pro", "high", null, "posix", false, null, 4);

        assertEquals("dsh", vo.getProvider());
        assertEquals("deepseek-v4-pro", vo.getModel());
        assertEquals("high", vo.getReasoningEffort());
        assertNull(vo.getContextWindow());
        assertTrue(vo.getCommand().startsWith("node harness-runtime/bin/autowonder-harness.mjs connect "));
        assertTrue(vo.getCommand().contains("--provider dsh"));
        assertTrue(vo.getCommand().contains("--model deepseek-v4-pro"));
        assertTrue(vo.getCommand().contains("--reasoning-effort high"));
        assertFalse(vo.getCommand().contains("--token-aware-enable"));
        assertFalse(vo.getCommand().contains("--context-window"));

        String edited = vo.getCommand().replace("--model deepseek-v4-pro", "--model deepseek-reasoner")
                .replace("--max-tasks 4", "--max-tasks 6") + " --debug";
        UpdateExecutorLaunchConfigRequest parsed = ExecutorLaunchCommandParser.parse(edited, vo.getCommand(), 2);
        assertEquals("deepseek-reasoner", parsed.getModel());
        assertEquals(6, parsed.getMaxConcurrentDispatches());
        assertEquals(Boolean.TRUE, parsed.getDebug());
        assertNull(parsed.getRuntimeVersion());

        String tampered = vo.getCommand().replace("--provider dsh", "--provider qoder");
        assertThrows(BizException.class, () -> ExecutorLaunchCommandParser.parse(tampered, vo.getCommand(), 2));
    }

    @Test
    void providerModelCatalogAcceptsDshProvider() {
        ProviderModelCatalogService catalog = new ProviderModelCatalogService(mock(RedisManager.class));
        assertEquals("dsh", ProviderModelCatalogService.providerForClientKind("DEEPSEEK_HARNESS"));
        assertEquals("dsh", catalog.read(1L, "dsh").getProvider());
    }
}
