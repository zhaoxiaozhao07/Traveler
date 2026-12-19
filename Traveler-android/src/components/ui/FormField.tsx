import React, { useState } from 'react';
import {
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  type StyleProp,
  type TextInputProps,
  type ViewStyle,
} from 'react-native';
import { Eye, EyeOff } from 'lucide-react-native';
import { useTheme } from '@/theme';

export interface FormFieldProps
  extends Omit<TextInputProps, 'style' | 'placeholderTextColor'> {
  label?: string;
  hint?: string;
  error?: string | null;
  required?: boolean;
  /** 是否使用等宽字体（适用于 URL、Token、JSON、Base64 公钥） */
  monospace?: boolean;
  /** 开启密码掩码并在右侧提供显隐切换按钮 */
  passwordToggle?: boolean;
  leftElement?: React.ReactNode;
  rightElement?: React.ReactNode;
  containerStyle?: StyleProp<ViewStyle>;
  inputContainerStyle?: StyleProp<ViewStyle>;
}

/**
 * 统一表单输入框组件：
 * 支持聚焦边框高亮、错误提示、等宽输入以及密码掩码显隐切换。
 */
export function FormField({
  label,
  hint,
  error,
  required = false,
  monospace = false,
  passwordToggle = false,
  secureTextEntry,
  multiline = false,
  editable = true,
  leftElement,
  rightElement,
  containerStyle,
  inputContainerStyle,
  onFocus,
  onBlur,
  ...rest
}: FormFieldProps) {
  const { colors, radii, spacing, touchTarget } = useTheme();
  const [focused, setFocused] = useState(false);
  const [revealed, setRevealed] = useState(false);

  const isPassword = Boolean(passwordToggle || secureTextEntry);
  const effectiveSecure = isPassword && !revealed;

  const borderColor = error
    ? colors.danger
    : focused
      ? colors.accent
      : colors.border;

  return (
    <View style={[styles.container, containerStyle]}>
      {label ? (
        <View style={styles.labelRow}>
          <Text
            style={{
              fontSize: 13.5,
              lineHeight: 18,
              fontWeight: '600',
              color: colors.foreground,
            }}
          >
            {label}
          </Text>
          {required ? (
            <Text style={{ color: colors.danger, fontSize: 13.5 }}> *</Text>
          ) : null}
        </View>
      ) : null}

      <View
        style={[
          styles.inputBox,
          {
            backgroundColor: editable ? colors.background : colors.sidebar,
            borderColor,
            borderRadius: radii.md,
            paddingHorizontal: spacing.md,
            minHeight: multiline ? 88 : 44,
            alignItems: multiline ? 'flex-start' : 'center',
          },
          inputContainerStyle,
        ]}
      >
        {leftElement ? <View style={styles.sideSlot}>{leftElement}</View> : null}

        <TextInput
          {...rest}
          editable={editable}
          multiline={multiline}
          secureTextEntry={effectiveSecure}
          placeholderTextColor={colors.foregroundExtraMuted}
          selectionColor={colors.accent}
          textAlignVertical={multiline ? 'top' : 'center'}
          onFocus={(e) => {
            setFocused(true);
            onFocus?.(e);
          }}
          onBlur={(e) => {
            setFocused(false);
            onBlur?.(e);
          }}
          style={[
            styles.input,
            {
              color: editable ? colors.foreground : colors.foregroundMuted,
              fontFamily: monospace ? 'monospace' : undefined,
              fontSize: monospace ? 13 : 14.5,
              paddingVertical: multiline ? 10 : 8,
            },
          ]}
        />

        {passwordToggle ? (
          <Pressable
            onPress={() => setRevealed((prev) => !prev)}
            hitSlop={touchTarget.hitSlop}
            accessibilityRole="button"
            accessibilityLabel={revealed ? '隐藏内容' : '显示内容'}
            style={styles.eyeButton}
          >
            {revealed ? (
              <EyeOff size={18} color={colors.foregroundMuted} />
            ) : (
              <Eye size={18} color={colors.foregroundMuted} />
            )}
          </Pressable>
        ) : null}

        {rightElement ? (
          <View style={styles.sideSlot}>{rightElement}</View>
        ) : null}
      </View>

      {error ? (
        <Text
          style={{
            marginTop: 4,
            fontSize: 12,
            lineHeight: 16,
            color: colors.danger,
          }}
        >
          {error}
        </Text>
      ) : hint ? (
        <Text
          style={{
            marginTop: 4,
            fontSize: 12,
            lineHeight: 16,
            color: colors.foregroundMuted,
          }}
        >
          {hint}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    width: '100%',
  },
  labelRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 6,
  },
  inputBox: {
    flexDirection: 'row',
    borderWidth: 1,
    gap: 8,
  },
  input: {
    flex: 1,
    minHeight: 40,
  },
  sideSlot: {
    justifyContent: 'center',
    alignItems: 'center',
  },
  eyeButton: {
    padding: 4,
    justifyContent: 'center',
    alignItems: 'center',
  },
});
