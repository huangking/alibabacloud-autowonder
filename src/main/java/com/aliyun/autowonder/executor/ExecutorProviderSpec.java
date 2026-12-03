package com.aliyun.autowonder.executor;

import com.aliyun.autowonder.executor.dto.SelectOptionVO;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Pattern;

/**
 * Declarative server-side metadata for every executor client kind and runtime provider.
 *
 * <p>Centralizes creatable status, capability flags, default/fallback models, and launcher shape
 * so adding a new harness (such as DeepSeek Harness {@code dsh} or another ACP-compatible CLI)
 * does not require scattering {@code isQoderFamily} branches across services.</p>
 */
public record ExecutorProviderSpec(
        String clientKind,
        String provider,
        String displayLabel,
        String descriptionKey,
        String defaultDescription,
        boolean creatable,
        boolean supportsModel,
        boolean supportsReasoningEffort,
        boolean supportsContextWindow,
        boolean supportsTokenProxy,
        boolean supportsDynamicModelCatalog,
        boolean allowsCustomModelId,
        String defaultModel,
        String defaultCreateModel,
        List<SelectOptionVO> fallbackModels,
        LauncherKind launcherKind
) {

    public enum LauncherKind {
        OFFICIAL_NPX,
        HARNESS_RUNTIME
    }

    private static final Pattern VALID_CUSTOM_MODEL_ID = Pattern.compile("^[A-Za-z0-9_.:/+-]{1,200}$");

    public static final String CLIENT_KIND_QODER_CLI = "QODER_CLI";
    public static final String CLIENT_KIND_QODER_CN_CLI = "QODER_CN_CLI";
    public static final String CLIENT_KIND_DEEPSEEK_HARNESS = "DEEPSEEK_HARNESS";

    public static final String PROVIDER_QODER = "qoder";
    public static final String PROVIDER_QODER_CN = "qodercn";
    public static final String PROVIDER_DSH = "dsh";
    public static final String PROVIDER_CLAUDE = "claude";
    public static final String PROVIDER_CODEX = "codex";
    public static final String PROVIDER_CURSOR = "cursor";

    public static final String QODER_DEFAULT_MODEL = "qmodel_latest";
    public static final String QODER_AUTO_MODEL = "auto";
    public static final String DSH_DEFAULT_MODEL = "deepseek-v4-flash";

    private static final List<SelectOptionVO> QODER_FALLBACK_MODELS = List.of(
            SelectOptionVO.of(QODER_AUTO_MODEL, "Auto (default)"),
            SelectOptionVO.of("ultimate", "Ultimate"),
            SelectOptionVO.of("performance", "Performance"),
            SelectOptionVO.of("efficient", "Efficient"),
            SelectOptionVO.of("lite", "Lite"),
            SelectOptionVO.of("qmodel_38max", "Qwen3.8-Max"),
            SelectOptionVO.of("qfmodel", "Qwen3.8-Flash"),
            SelectOptionVO.of(QODER_DEFAULT_MODEL, "Qwen3.7-Max"),
            SelectOptionVO.of("qmodel", "Qwen3.7-Plus"),
            SelectOptionVO.of("kmodel_latest", "Kimi-K3"),
            SelectOptionVO.of("kmodel", "Kimi-K2.7-Code"),
            SelectOptionVO.of("gmodel", "GLM-5.3"),
            SelectOptionVO.of("gfmodel", "GLM-5.3-Flash"),
            SelectOptionVO.of("dmodel", "DeepSeek-V4-Pro"),
            SelectOptionVO.of("dfmodel", "DeepSeek-V4-Flash"),
            SelectOptionVO.of("mmodel", "MiniMax-M3"));

    private static final List<SelectOptionVO> DSH_FALLBACK_MODELS = List.of(
            SelectOptionVO.of("deepseek-v4-flash", "DeepSeek-V4-Flash"),
            SelectOptionVO.of("deepseek-v4-pro", "DeepSeek-V4-Pro"),
            SelectOptionVO.of("deepseek-chat", "DeepSeek Chat"),
            SelectOptionVO.of("deepseek-reasoner", "DeepSeek Reasoner"));

    private static final List<ExecutorProviderSpec> ALL_SPECS = List.of(
            new ExecutorProviderSpec(
                    CLIENT_KIND_QODER_CLI,
                    PROVIDER_QODER,
                    "Qoder CLI",
                    "executor.option.client.qoder_cli.description",
                    "国际版 Qoder CLI 执行器",
                    true,
                    true,
                    true,
                    true,
                    true,
                    true,
                    false,
                    QODER_DEFAULT_MODEL,
                    QODER_AUTO_MODEL,
                    QODER_FALLBACK_MODELS,
                    LauncherKind.OFFICIAL_NPX),
            new ExecutorProviderSpec(
                    CLIENT_KIND_QODER_CN_CLI,
                    PROVIDER_QODER_CN,
                    "Qoder CLI CN",
                    "executor.option.client.qoder_cn_cli.description",
                    "国内版 Qoder CLI 执行器",
                    true,
                    true,
                    true,
                    true,
                    true,
                    true,
                    false,
                    QODER_DEFAULT_MODEL,
                    QODER_AUTO_MODEL,
                    QODER_FALLBACK_MODELS,
                    LauncherKind.OFFICIAL_NPX),
            new ExecutorProviderSpec(
                    CLIENT_KIND_DEEPSEEK_HARNESS,
                    PROVIDER_DSH,
                    "DeepSeek Harness (dsh)",
                    "executor.option.client.deepseek_harness.description",
                    "DeepSeek Harness (dsh) ACP 执行器",
                    true,
                    true,
                    true,
                    false,
                    false,
                    true,
                    true,
                    DSH_DEFAULT_MODEL,
                    DSH_DEFAULT_MODEL,
                    DSH_FALLBACK_MODELS,
                    LauncherKind.HARNESS_RUNTIME),
            new ExecutorProviderSpec(
                    "CLAUDE_CODE",
                    PROVIDER_CLAUDE,
                    "Claude Code",
                    null,
                    "Claude Code",
                    false,
                    false,
                    false,
                    false,
                    false,
                    false,
                    false,
                    null,
                    null,
                    List.of(),
                    LauncherKind.OFFICIAL_NPX),
            new ExecutorProviderSpec(
                    "CODEX_CLI",
                    PROVIDER_CODEX,
                    "Codex CLI",
                    null,
                    "Codex CLI",
                    false,
                    false,
                    false,
                    false,
                    false,
                    false,
                    false,
                    null,
                    null,
                    List.of(),
                    LauncherKind.OFFICIAL_NPX),
            new ExecutorProviderSpec(
                    "CURSOR_CLI",
                    PROVIDER_CURSOR,
                    "Cursor CLI",
                    null,
                    "Cursor CLI",
                    false,
                    false,
                    false,
                    false,
                    false,
                    false,
                    false,
                    null,
                    null,
                    List.of(),
                    LauncherKind.OFFICIAL_NPX));

    private static final Map<String, ExecutorProviderSpec> BY_CLIENT_KIND;
    private static final Map<String, ExecutorProviderSpec> BY_PROVIDER;
    private static final List<ExecutorProviderSpec> CREATABLE;
    private static final List<String> DYNAMIC_CATALOG_PROVIDERS;

    static {
        Map<String, ExecutorProviderSpec> byKind = new LinkedHashMap<>();
        Map<String, ExecutorProviderSpec> byProvider = new LinkedHashMap<>();
        for (ExecutorProviderSpec spec : ALL_SPECS) {
            byKind.put(spec.clientKind(), spec);
            byProvider.put(spec.provider(), spec);
        }
        BY_CLIENT_KIND = Map.copyOf(byKind);
        BY_PROVIDER = Map.copyOf(byProvider);
        CREATABLE = ALL_SPECS.stream().filter(ExecutorProviderSpec::creatable).toList();
        DYNAMIC_CATALOG_PROVIDERS = ALL_SPECS.stream()
                .filter(ExecutorProviderSpec::supportsDynamicModelCatalog)
                .map(ExecutorProviderSpec::provider)
                .toList();
    }

    public static List<ExecutorProviderSpec> creatableSpecs() {
        return CREATABLE;
    }

    public static List<String> dynamicCatalogProviders() {
        return DYNAMIC_CATALOG_PROVIDERS;
    }

    public static ExecutorProviderSpec byClientKind(String clientKind) {
        if (clientKind == null) {
            return null;
        }
        return BY_CLIENT_KIND.get(clientKind.trim().toUpperCase(Locale.ROOT));
    }

    public static ExecutorProviderSpec byProvider(String provider) {
        if (provider == null) {
            return null;
        }
        return BY_PROVIDER.get(provider.trim().toLowerCase(Locale.ROOT));
    }

    public static boolean isValidCustomModelId(String model) {
        return model != null && VALID_CUSTOM_MODEL_ID.matcher(model.trim()).matches();
    }

    public boolean isQoderFamily() {
        return PROVIDER_QODER.equals(provider) || PROVIDER_QODER_CN.equals(provider);
    }
}
