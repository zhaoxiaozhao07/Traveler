/**
 * Traveler 移动端设计令牌系统。
 * 融合 Paseo 中性 Zinc 灰阶表面阶梯与 Orca 高对比度语义平面规范，
 * 默认采用明亮模式（Light First），并完整提供深色模式语义色彩与排版尺度。
 */

export type ThemeMode = 'light' | 'dark' | 'system';
export type ResolvedTheme = 'light' | 'dark';

export interface ThemeColors {
  /** 主对话阅读画布、编辑器阅读底色、模态面板主底色 */
  background: string;
  /** surface0 语义别名，等同 background */
  surface0: string;
  /** 思考折叠块、工具调用卡、设置分组卡片底色 */
  card: string;
  /** surface1 语义别名，等同 card */
  surface1: string;
  /** 左侧导航抽屉底色、用户消息气泡、分段控制器轨道、代码块底色 */
  sidebar: string;
  /** surface2 语义别名，等同 sidebar */
  surface2: string;
  /** 列表行按压反馈态、侧边栏当前选中角色卡底色 */
  surfaceActive: string;
  /** surface3 语义别名，等同 surfaceActive */
  surface3: string;
  /** 卡片外边框、顶部状态栏下分割线、输入框常态描边 */
  border: string;
  /** 设置列表项内部分割细线、表格单元格内线 */
  borderSubtle: string;
  /** 正文主文字、角色名称、一级标题 */
  foreground: string;
  /** 次要说明文字、思考块正文、工具参数摘要、未选中标签 */
  foregroundMuted: string;
  /** 时间戳、字数统计、输入框占位提示文字 */
  foregroundExtraMuted: string;
  /** 主发送按钮、阶段确认推进按钮、核心 CTA 胶囊 */
  primary: string;
  /** primary 背景上的高对比前景文字 */
  primaryFg: string;
  /** 品牌焦点色：推进剧情激活态、状态数值微光闪烁、链接、已选徽标 */
  accent: string;
  /** 品牌焦点浅底色 */
  accentSoft: string;
  /** 在线/已就绪圆点、MCP connected、文件已确认徽标前景 */
  statusDotOnline: string;
  /** 在线/已就绪状态浅底色 */
  statusDotOnlineSoft: string;
  /** 重连同步中、已转写徽标、工具执行中指示点前景 */
  statusDotRunning: string;
  /** 运行中状态浅底色 */
  statusDotRunningSoft: string;
  /** 导演调试视角顶栏警示条、隐藏状态字段琥珀徽标、AI 补充待审徽标前景 */
  directorWarn: string;
  /** 警示琥珀浅底色 */
  warnSoft: string;
  /** 连接断开圆点、中断生成按钮、Git 时空回退与删除高危确认前景 */
  danger: string;
  /** 高危操作浅红底色 */
  dangerSoft: string;
  /** 构建师“已编辑”状态紫色前景 */
  editedPurple: string;
  /** 构建师“已编辑”状态浅紫底色 */
  editedPurpleSoft: string;
  /** Diff 新增行前景 */
  diffAddFg: string;
  /** Diff 新增行淡绿底色 */
  diffAddBg: string;
  /** Diff 删除行前景 */
  diffDelFg: string;
  /** Diff 删除行淡红底色 */
  diffDelBg: string;
  /** 模态遮罩层背景色 */
  overlay: string;
}

/** 明亮模式语义色彩令牌（默认主打） */
export const lightColors: ThemeColors = {
  background: '#FFFFFF',
  surface0: '#FFFFFF',
  card: '#FAFAFA',
  surface1: '#FAFAFA',
  sidebar: '#F4F4F5',
  surface2: '#F4F4F5',
  surfaceActive: '#E4E4E7',
  surface3: '#E4E4E7',
  border: '#E4E4E7',
  borderSubtle: '#F1F1F4',
  foreground: '#18181B',
  foregroundMuted: '#71717A',
  foregroundExtraMuted: '#A1A1AA',
  primary: '#18181B',
  primaryFg: '#FAFAFA',
  accent: '#2563EB',
  accentSoft: '#EFF6FF',
  statusDotOnline: '#299F51',
  statusDotOnlineSoft: '#DCFCE7',
  statusDotRunning: '#268AE0',
  statusDotRunningSoft: '#DBEAFE',
  directorWarn: '#B45309',
  warnSoft: '#FEF3C7',
  danger: '#DC2626',
  dangerSoft: '#FEE2E2',
  editedPurple: '#7C3AED',
  editedPurpleSoft: '#F3E8FF',
  diffAddFg: '#15803D',
  diffAddBg: '#F0FDF4',
  diffDelFg: '#B91C1C',
  diffDelBg: '#FEF2F2',
  overlay: 'rgba(24, 24, 27, 0.42)',
};

/** 深色模式语义色彩令牌（夜间护眼纯粹深灰） */
export const darkColors: ThemeColors = {
  background: '#121214',
  surface0: '#121214',
  card: '#18181B',
  surface1: '#18181B',
  sidebar: '#1F1F23',
  surface2: '#1F1F23',
  surfaceActive: '#27272A',
  surface3: '#27272A',
  border: '#27272A',
  borderSubtle: '#202024',
  foreground: '#F4F4F5',
  foregroundMuted: '#A1A1AA',
  foregroundExtraMuted: '#71717A',
  primary: '#F4F4F5',
  primaryFg: '#18181B',
  accent: '#60A5FA',
  accentSoft: '#172554',
  statusDotOnline: '#35C264',
  statusDotOnlineSoft: '#14532D',
  statusDotRunning: '#5CAAF6',
  statusDotRunningSoft: '#1E3A8A',
  directorWarn: '#FBBF24',
  warnSoft: '#451A03',
  danger: '#F87171',
  dangerSoft: '#450A0A',
  editedPurple: '#A78BFA',
  editedPurpleSoft: '#2E1065',
  diffAddFg: '#4ADE80',
  diffAddBg: '#052E16',
  diffDelFg: '#F87171',
  diffDelBg: '#450A0A',
  overlay: 'rgba(0, 0, 0, 0.65)',
};

/** 排版尺度（适配中文长篇角色扮演沉浸阅读） */
export const typography = {
  /** 主对话正文（15.5sp / 26sp，约 1.68 倍行距） */
  body: {
    fontSize: 15.5,
    lineHeight: 26,
  },
  /** 常规紧凑正文 */
  bodyCompact: {
    fontSize: 14.5,
    lineHeight: 22,
  },
  /** 思考块与工具摘要文字 */
  secondary: {
    fontSize: 13.5,
    lineHeight: 20,
  },
  /** 辅助说明与标签文字 */
  caption: {
    fontSize: 12,
    lineHeight: 16,
  },
  /** 极小角标与微提示文字 */
  micro: {
    fontSize: 11,
    lineHeight: 14,
  },
  /** 页面顶部导航标题 */
  title: {
    fontSize: 18,
    lineHeight: 24,
    fontWeight: '600' as const,
  },
  /** 卡片与分组区块标题 */
  sectionTitle: {
    fontSize: 15,
    lineHeight: 20,
    fontWeight: '600' as const,
  },
  /** 向导或弹窗大标题 */
  heading: {
    fontSize: 22,
    lineHeight: 30,
    fontWeight: '700' as const,
  },
  /** 等宽代码与 JSON 字体 */
  code: {
    fontSize: 13,
    lineHeight: 20,
    fontFamily: 'monospace' as const,
  },
  /** 长文本段落间距 */
  paragraphGap: 10,
} as const;

/** 克制统一的圆角阶梯 */
export const radii = {
  /** 用户气泡指向尾角等极小圆角 */
  xs: 4,
  /** 内嵌小徽标 */
  sm: 6,
  /** 输入框与二级按钮 */
  md: 10,
  /** 分组卡片、思考块、工具卡片、用户气泡 */
  card: 14,
  /** 底部抽屉顶部圆角 */
  sheet: 20,
  /** 多行展开后的输入胶囊圆角 */
  composerExpanded: 24,
  /** 全胶囊控件 */
  pill: 9999,
} as const;

/** 统一间距阶梯 */
export const spacing = {
  xxs: 2,
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 20,
  xxl: 24,
  xxxl: 32,
} as const;

/** Android 触控热区规范 */
export const touchTarget = {
  minSize: 44,
  hitSlop: { top: 8, bottom: 8, left: 8, right: 8 },
} as const;

export interface Theme {
  mode: ResolvedTheme;
  isDark: boolean;
  colors: ThemeColors;
  typography: typeof typography;
  radii: typeof radii;
  spacing: typeof spacing;
  touchTarget: typeof touchTarget;
}

export const lightTheme: Theme = {
  mode: 'light',
  isDark: false,
  colors: lightColors,
  typography,
  radii,
  spacing,
  touchTarget,
};

export const darkTheme: Theme = {
  mode: 'dark',
  isDark: true,
  colors: darkColors,
  typography,
  radii,
  spacing,
  touchTarget,
};

/** 根据解析后的主题模式获取完整主题对象 */
export function getTheme(resolved: ResolvedTheme): Theme {
  return resolved === 'dark' ? darkTheme : lightTheme;
}
