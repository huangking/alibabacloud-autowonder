package com.aliyun.autowonder.executor;

import com.aliyun.autowonder.common.error.BizException;
import com.aliyun.autowonder.common.error.ErrorCode;
import com.aliyun.autowonder.common.i18n.SystemMessages;
import com.aliyun.autowonder.executor.dto.ExecutorLaunchOptionsVO;
import com.aliyun.autowonder.executor.dto.ProviderModelCatalogItemVO;
import com.aliyun.autowonder.executor.dto.ProviderModelCatalogVO;
import com.aliyun.autowonder.executor.dto.SelectOptionVO;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * Single server-side source of truth for the values the executor page lets an operator pick.
 * Mirrors frontend/src/features/executor/qoderOptions.ts so an MCP caller sees exactly the same
 * choices, labels and defaults as the page instead of hardcoding them.
 */
@Service
public class ExecutorLaunchOptionsService {

    private static final Logger log = LoggerFactory.getLogger(ExecutorLaunchOptionsService.class);

    public static final String CLIENT_KIND_QODER_CLI = ExecutorProviderSpec.CLIENT_KIND_QODER_CLI;
    public static final String CLIENT_KIND_QODER_CN_CLI = ExecutorProviderSpec.CLIENT_KIND_QODER_CN_CLI;
    public static final String CLIENT_KIND_DEEPSEEK_HARNESS = ExecutorProviderSpec.CLIENT_KIND_DEEPSEEK_HARNESS;
    public static final String PROVIDER_QODER = ExecutorProviderSpec.PROVIDER_QODER;
    public static final String PROVIDER_QODER_CN = ExecutorProviderSpec.PROVIDER_QODER_CN;
    public static final String PROVIDER_DSH = ExecutorProviderSpec.PROVIDER_DSH;
    public static final String PROVIDER_CLAUDE = ExecutorProviderSpec.PROVIDER_CLAUDE;
    public static final String PROVIDER_CODEX = ExecutorProviderSpec.PROVIDER_CODEX;
    public static final String PROVIDER_CURSOR = ExecutorProviderSpec.PROVIDER_CURSOR;

    public static final String MEMORY_MODE_PLATFORM = "platform";
    public static final String MEMORY_MODE_PROVIDER_LOCAL = "provider-local";
    public static final String MEMORY_MODE_NONE = "none";
    public static final String DEFAULT_MEMORY_MODE = MEMORY_MODE_PLATFORM;

    public static final String AUTO_MODEL = ExecutorProviderSpec.QODER_AUTO_MODEL;
    /**
     * The literal the page pre-fills before it validates against the live catalog. Usable model ids are rotated
     * in Redis, so this is only a hint: {@link #chooseModel} demotes it once the catalog stops offering it.
     */
    public static final String DEFAULT_MODEL = ExecutorProviderSpec.QODER_DEFAULT_MODEL;
    public static final String DEFAULT_CONTEXT_WINDOW = "260000";
    public static final String DEFAULT_REASONING_EFFORT = "medium";
    public static final String ULTIMATE_MODEL = "ultimate";
    public static final String ULTIMATE_REASONING_EFFORT = "high";

    private static final List<SelectOptionVO> MEMORY_MODES = List.of(
            new SelectOptionVO(MEMORY_MODE_PLATFORM, "平台记忆（推荐）", "由 AutoWonder 注入平台记忆"),
            new SelectOptionVO(MEMORY_MODE_PROVIDER_LOCAL, "本机 Agent 记忆", "使用执行器本机的 Agent 记忆"),
            new SelectOptionVO(MEMORY_MODE_NONE, "关闭记忆", "不注入任何记忆"));

    private static final List<SelectOptionVO> CONTEXT_WINDOWS = List.of(
            SelectOptionVO.of("1000000", "1M"),
            SelectOptionVO.of("400000", "400K"),
            SelectOptionVO.of("260000", "260K"));

    private static final List<SelectOptionVO> REASONING_EFFORTS = List.of(
            SelectOptionVO.of("max", "Max"),
            SelectOptionVO.of("xhigh", "Extra High"),
            SelectOptionVO.of("high", "High"),
            SelectOptionVO.of("medium", "Medium"),
            SelectOptionVO.of("low", "Low"),
            SelectOptionVO.of("none", "None"));

    private final ProviderModelCatalogService modelCatalogService;

    public ExecutorLaunchOptionsService(ProviderModelCatalogService modelCatalogService) {
        this.modelCatalogService = modelCatalogService;
    }

    public static List<SelectOptionVO> creatableClientKinds() {
        return ExecutorProviderSpec.creatableSpecs().stream()
                .map(spec -> new SelectOptionVO(
                        spec.clientKind(),
                        spec.displayLabel(),
                        spec.descriptionKey() == null
                                ? spec.defaultDescription()
                                : SystemMessages.render(spec.descriptionKey(), null, spec.defaultDescription())))
                .toList();
    }

    public static List<String> creatableClientKindValues() {
        return ExecutorProviderSpec.creatableSpecs().stream()
                .map(ExecutorProviderSpec::clientKind)
                .toList();
    }

    public static List<String> memoryModeValues() {
        return values(MEMORY_MODES);
    }

    public static List<String> contextWindowValues() {
        return values(CONTEXT_WINDOWS);
    }

    public static List<String> reasoningEffortValues() {
        return values(REASONING_EFFORTS);
    }

    public static List<SelectOptionVO> fallbackModels() {
        return fallbackModelsFor(PROVIDER_QODER);
    }

    public static List<SelectOptionVO> fallbackModelsFor(String provider) {
        ExecutorProviderSpec spec = ExecutorProviderSpec.byProvider(provider);
        if (spec == null || spec.fallbackModels().isEmpty()) {
            return List.of();
        }
        return spec.fallbackModels().stream().map(option -> SelectOptionVO.of(option.getValue(),
                List.of("auto", "ultimate", "performance", "efficient", "lite").contains(option.getValue())
                        ? SystemMessages.render("executor.option.model." + option.getValue(), null, option.getLabel())
                        : option.getLabel())).toList();
    }

    public static String resolveProvider(String clientKind) {
        ExecutorProviderSpec spec = ExecutorProviderSpec.byClientKind(clientKind);
        return spec == null ? PROVIDER_CLAUDE : spec.provider();
    }

    public static boolean isQoderFamily(String provider) {
        return PROVIDER_QODER.equals(provider) || PROVIDER_QODER_CN.equals(provider);
    }

    public static boolean supportsModel(String provider) {
        ExecutorProviderSpec spec = ExecutorProviderSpec.byProvider(provider);
        return spec != null && spec.supportsModel();
    }

    public static boolean supportsReasoningEffort(String provider) {
        ExecutorProviderSpec spec = ExecutorProviderSpec.byProvider(provider);
        return spec != null && spec.supportsReasoningEffort();
    }

    public static boolean supportsContextWindow(String provider) {
        ExecutorProviderSpec spec = ExecutorProviderSpec.byProvider(provider);
        return spec != null && spec.supportsContextWindow();
    }

    public static boolean allowsCustomModelId(String provider) {
        ExecutorProviderSpec spec = ExecutorProviderSpec.byProvider(provider);
        return spec != null && spec.allowsCustomModelId();
    }

    public static boolean supportsDynamicModelCatalog(String provider) {
        ExecutorProviderSpec spec = ExecutorProviderSpec.byProvider(provider);
        return spec != null && spec.supportsDynamicModelCatalog();
    }

    /** Returns the canonical client kind, or null when the page would not offer it. */
    public static String canonicalClientKind(String clientKind) {
        ExecutorProviderSpec spec = ExecutorProviderSpec.byClientKind(clientKind);
        return spec == null ? null : spec.clientKind();
    }

    public static boolean isCreatableClientKind(String clientKind) {
        ExecutorProviderSpec spec = ExecutorProviderSpec.byClientKind(clientKind);
        return spec != null && spec.creatable();
    }

    /**
     * Every value the launch-command form offers for one client kind, with the page's defaults. The live catalog is
     * read for {@code tenantId} only, so a workspace never sees another workspace's quota-limited model list.
     */
    public ExecutorLaunchOptionsVO launchOptions(long tenantId, String clientKind) {
        String canonical = requireCreatableClientKind(clientKind);
        ExecutorProviderSpec spec = ExecutorProviderSpec.byClientKind(canonical);
        String provider = spec.provider();
        ProviderModelCatalogVO catalog = liveCatalog(tenantId, provider);
        List<SelectOptionVO> models = catalog == null ? fallbackModelsFor(provider) : toOptions(catalog.getModels());
        ExecutorLaunchOptionsVO vo = new ExecutorLaunchOptionsVO();
        vo.setClientKind(canonical);
        vo.setProvider(provider);
        vo.setModels(models);
        vo.setReasoningEfforts(spec.supportsReasoningEffort()
                ? REASONING_EFFORTS.stream().map(option -> SelectOptionVO.of(option.getValue(),
                        SystemMessages.render("executor.option.reasoning." + option.getValue(), null, option.getLabel()))).toList()
                : List.of());
        vo.setContextWindows(spec.supportsContextWindow()
                ? CONTEXT_WINDOWS.stream().map(option -> SelectOptionVO.of(option.getValue(), option.getLabel())).toList()
                : List.of());
        vo.setMemoryModes(MEMORY_MODES.stream().map(option -> new SelectOptionVO(option.getValue(),
                SystemMessages.render("executor.option.memory." + option.getValue().replace('-', '_') + ".label", null, option.getLabel()),
                SystemMessages.render("executor.option.memory." + option.getValue().replace('-', '_') + ".description", null, option.getDescription()))).toList());
        vo.setDefaultModel(spec.supportsModel() ? chooseModel(models, spec.defaultModel()) : null);
        vo.setDefaultCreateModel(spec.supportsModel() ? chooseModel(models, spec.defaultCreateModel()) : null);
        vo.setDefaultReasoningEffort(spec.supportsReasoningEffort() ? defaultReasoningEffort(vo.getDefaultModel()) : null);
        vo.setDefaultContextWindow(spec.supportsContextWindow() ? DEFAULT_CONTEXT_WINDOW : null);
        vo.setDefaultMemoryMode(DEFAULT_MEMORY_MODE);
        vo.setModelCatalogLastSuccessfulAt(catalog == null ? null : catalog.getLastSuccessfulAt());
        return vo;
    }

    /**
     * The catalog Redis refreshes automatically for one workspace and provider, or null while that workspace has no
     * usable snapshot, so a caller can report "no live ids yet" instead of passing the built-in fallback list off as
     * the current one.
     */
    public ProviderModelCatalogVO liveCatalog(long tenantId, String provider) {
        if (!supportsDynamicModelCatalog(provider)) {
            return null;
        }
        ProviderModelCatalogVO catalog = readCatalogQuietly(tenantId, provider);
        return catalog == null || toOptions(catalog.getModels()).isEmpty() ? null : catalog;
    }

    /**
     * The ids the workspace's catalog currently holds for one provider, in catalog order. Empty while no usable
     * snapshot exists, so a caller can tell "no live ids yet" apart from the built-in fallback list.
     */
    public List<String> liveModelIds(long tenantId, String provider) {
        ProviderModelCatalogVO catalog = liveCatalog(tenantId, provider);
        return catalog == null ? List.of() : values(toOptions(catalog.getModels()));
    }

    /** The workspace's live provider catalog when one exists, otherwise the fallback list the page also uses. */
    public List<SelectOptionVO> models(long tenantId, String provider) {
        if (!supportsModel(provider)) {
            return List.of();
        }
        ProviderModelCatalogVO catalog = supportsDynamicModelCatalog(provider)
                ? readCatalogQuietly(tenantId, provider) : null;
        List<SelectOptionVO> models = catalog == null ? List.of() : toOptions(catalog.getModels());
        return models.isEmpty() ? fallbackModelsFor(provider) : models;
    }

    public String requireCreatableClientKind(String clientKind) {
        return requireCreatableClientKind(clientKind, ErrorCode.MCP_TOOL_ARGUMENT_INVALID);
    }

    /**
     * The one client-kind gate every create entry shares (MCP and REST), so neither can persist a null
     * or non-creatable kind. Each entry passes the error code its own callers understand.
     */
    public static String requireCreatableClientKind(String clientKind, ErrorCode invalid) {
        if (!isCreatableClientKind(clientKind)) {
            throw BizException.keyed(invalid, "executor.option.only_supported",
                    new Object[]{"clientKind", String.join("/", creatableClientKindValues())},
                    "clientKind 仅支持 " + String.join("/", creatableClientKindValues()));
        }
        return canonicalClientKind(clientKind);
    }

    public String resolveMemoryMode(String requested) {
        if (isBlank(requested)) {
            return DEFAULT_MEMORY_MODE;
        }
        String value = requested.trim();
        if (memoryModeValues().contains(value)) {
            return value;
        }
        throw invalid("memoryMode", memoryModeValues());
    }

    public String resolveContextWindow(String requested) {
        if (isBlank(requested)) {
            return DEFAULT_CONTEXT_WINDOW;
        }
        String value = requested.trim();
        if (contextWindowValues().contains(value)) {
            return value;
        }
        throw invalid("contextWindow", contextWindowValues());
    }

    public String resolveReasoningEffort(String model, String requested) {
        if (isBlank(requested)) {
            return defaultReasoningEffort(model);
        }
        String value = requested.trim();
        if (reasoningEffortValues().contains(value)) {
            return value;
        }
        throw invalid("reasoningEffort", reasoningEffortValues());
    }

    public static String defaultReasoningEffort(String model) {
        return ULTIMATE_MODEL.equals(model) ? ULTIMATE_REASONING_EFFORT : DEFAULT_REASONING_EFFORT;
    }

    /** Mirrors the page's chooseQoderModel(): keep the preferred model while it is still offered. */
    public static String chooseModel(List<SelectOptionVO> models, String preferred) {
        List<String> modelValues = values(models);
        if (preferred != null && modelValues.contains(preferred)) {
            return preferred;
        }
        if (modelValues.contains(AUTO_MODEL)) {
            return AUTO_MODEL;
        }
        return modelValues.isEmpty() ? preferred : modelValues.get(0);
    }

    private ProviderModelCatalogVO readCatalogQuietly(long tenantId, String provider) {
        if (modelCatalogService == null) {
            return null;
        }
        try {
            return modelCatalogService.read(tenantId, provider);
        } catch (RuntimeException exception) {
            log.warn("provider model catalog unavailable tenantId={} provider={}, falling back to static models",
                    tenantId, provider, exception);
            return null;
        }
    }

    private static List<SelectOptionVO> toOptions(List<ProviderModelCatalogItemVO> items) {
        List<SelectOptionVO> options = new ArrayList<>();
        if (items == null) {
            return options;
        }
        for (ProviderModelCatalogItemVO item : items) {
            if (item == null || isBlank(item.getId())) {
                continue;
            }
            String label = isBlank(item.getName()) ? item.getId() : item.getName();
            options.add(SelectOptionVO.of(item.getId(), label));
        }
        return options;
    }

    private static List<String> values(List<SelectOptionVO> options) {
        List<String> values = new ArrayList<>(options.size());
        for (SelectOptionVO option : options) {
            values.add(option.getValue());
        }
        return List.copyOf(values);
    }

    private static boolean isBlank(String value) {
        return value == null || value.isBlank();
    }

    private static BizException invalid(String field, List<String> allowed) {
        return BizException.keyed(ErrorCode.MCP_TOOL_ARGUMENT_INVALID, "executor.option.only_supported",
                new Object[]{field, String.join("/", allowed)}, field + " 仅支持 " + String.join("/", allowed));
    }
}
