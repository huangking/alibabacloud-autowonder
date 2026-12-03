export interface QoderPatPreset {
  key: 'qoder' | 'qodercn' | 'deepseek';
  name: 'QODER_PERSONAL_ACCESS_TOKEN' | 'QODERCN_PERSONAL_ACCESS_TOKEN' | 'DEEPSEEK_API_KEY';
  tokenUrl: string;
  labelKey: 'presetQoderPat' | 'presetQoderCnPat' | 'presetDeepSeekKey';
  hintKey: 'presetQoderPatHint' | 'presetQoderCnPatHint' | 'presetDeepSeekKeyHint';
  descriptionKey: 'patDescription' | 'patDescriptionCn' | 'deepseekKeyDescription';
}

export const QODER_PAT_PRESETS: readonly QoderPatPreset[] = [
  {
    key: 'qoder',
    name: 'QODER_PERSONAL_ACCESS_TOKEN',
    tokenUrl: 'https://qoder.com/account/integrations',
    labelKey: 'presetQoderPat',
    hintKey: 'presetQoderPatHint',
    descriptionKey: 'patDescription',
  },
  {
    key: 'qodercn',
    name: 'QODERCN_PERSONAL_ACCESS_TOKEN',
    tokenUrl: 'https://qoder.cn/account/integrations',
    labelKey: 'presetQoderCnPat',
    hintKey: 'presetQoderCnPatHint',
    descriptionKey: 'patDescriptionCn',
  },
  {
    key: 'deepseek',
    name: 'DEEPSEEK_API_KEY',
    tokenUrl: 'https://platform.deepseek.com/api_keys',
    labelKey: 'presetDeepSeekKey',
    hintKey: 'presetDeepSeekKeyHint',
    descriptionKey: 'deepseekKeyDescription',
  },
];