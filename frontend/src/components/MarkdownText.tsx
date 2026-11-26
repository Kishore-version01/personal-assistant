import React from 'react';
import { View, Text, StyleSheet, Platform, StyleProp, TextStyle } from 'react-native';

interface MarkdownTextProps {
  content: string;
  isUser?: boolean;
  baseStyle?: StyleProp<TextStyle>;
}

// Inline token patterns: ***bold-italic***, **bold**, *italic*, _italic_, `code`
const INLINE_REGEX = /(\*\*\*[^*]+\*\*\*|\*\*[^*]+\*\*|\*[^*]+\*|_[^_]+_|`[^`]+`)/g;

/**
 * Parses and renders inline markdown tokens (bold, italic, code).
 */
export function renderInlineTokens(
  text: string,
  keyPrefix: string,
  isUser: boolean,
  baseStyle?: StyleProp<TextStyle>,
  boldStyle?: StyleProp<TextStyle>
) {
  const parts = text.split(INLINE_REGEX);

  return parts.map((part, index) => {
    if (!part) return null;
    const tokenKey = `${keyPrefix}-${index}`;

    // Bold + Italic: ***text***
    if (part.startsWith('***') && part.endsWith('***') && part.length >= 6) {
      return (
        <Text
          key={tokenKey}
          style={[
            baseStyle,
            boldStyle,
            { fontWeight: '700', fontStyle: 'italic' },
            isUser ? styles.textUser : styles.textAssistant,
          ]}
        >
          {part.slice(3, -3)}
        </Text>
      );
    }

    // Bold: **text**
    if (part.startsWith('**') && part.endsWith('**') && part.length >= 4) {
      return (
        <Text
          key={tokenKey}
          style={[
            baseStyle,
            boldStyle,
            { fontWeight: '700' },
            isUser ? styles.textUser : styles.textAssistantBold,
          ]}
        >
          {part.slice(2, -2)}
        </Text>
      );
    }

    // Italic: *text* or _text_
    if (
      (part.startsWith('*') && part.endsWith('*') && part.length >= 2) ||
      (part.startsWith('_') && part.endsWith('_') && part.length >= 2)
    ) {
      return (
        <Text
          key={tokenKey}
          style={[
            baseStyle,
            { fontStyle: 'italic' },
            isUser ? styles.textUser : styles.textAssistant,
          ]}
        >
          {part.slice(1, -1)}
        </Text>
      );
    }

    // Inline Code: `code`
    if (part.startsWith('`') && part.endsWith('`') && part.length >= 2) {
      return (
        <Text
          key={tokenKey}
          style={[
            styles.inlineCode,
            isUser ? styles.inlineCodeUser : styles.inlineCodeAssistant,
          ]}
        >
          {part.slice(1, -1)}
        </Text>
      );
    }

    // Plain text
    return (
      <Text
        key={tokenKey}
        style={[baseStyle, isUser ? styles.textUser : styles.textAssistant]}
      >
        {part}
      </Text>
    );
  });
}

/**
 * Lightweight, zero-dependency Markdown renderer for React Native & Web.
 * Supports:
 * - Headings (#, ##, ###, ####)
 * - Horizontal rules (---, ***)
 * - Bullet lists (*, -, +)
 * - Numbered lists (1., 2.)
 * - Code blocks (```lang ... ```)
 * - Blockquotes (> )
 * - Inlines (**bold**, *italic*, `code`)
 */
export const MarkdownText: React.FC<MarkdownTextProps> = React.memo(
  ({ content, isUser = false, baseStyle }) => {
    if (!content) return null;

    const rawLines = content.split('\n');
    const elements: React.ReactNode[] = [];

    let inCodeBlock = false;
    let codeBuffer: string[] = [];
    let codeBlockIndex = 0;

    for (let i = 0; i < rawLines.length; i++) {
      const line = rawLines[i];
      const trimmed = line.trim();

      // 1. Code Block boundary
      if (trimmed.startsWith('```')) {
        if (inCodeBlock) {
          // Closing code block
          elements.push(
            <View key={`code-${codeBlockIndex++}`} style={styles.codeBlock}>
              <Text style={styles.codeBlockText}>{codeBuffer.join('\n')}</Text>
            </View>
          );
          codeBuffer = [];
          inCodeBlock = false;
        } else {
          // Opening code block
          inCodeBlock = true;
        }
        continue;
      }

      if (inCodeBlock) {
        codeBuffer.push(line);
        continue;
      }

      // 2. Empty line -> vertical breathing space
      if (!trimmed) {
        elements.push(<View key={`spacer-${i}`} style={styles.lineSpacer} />);
        continue;
      }

      // 3. Horizontal Rule: ---, ***, ___
      if (/^(---|---|\*\*\*|___)$/.test(trimmed)) {
        elements.push(
          <View
            key={`hr-${i}`}
            style={[styles.divider, isUser ? styles.dividerUser : styles.dividerAssistant]}
          />
        );
        continue;
      }

      // 4. Headings
      if (trimmed.startsWith('# ')) {
        elements.push(
          <Text key={`h1-${i}`} style={[styles.h1, isUser ? styles.textUser : styles.h1Assistant]}>
            {renderInlineTokens(trimmed.slice(2), `h1-${i}`, isUser)}
          </Text>
        );
        continue;
      }
      if (trimmed.startsWith('## ')) {
        elements.push(
          <Text key={`h2-${i}`} style={[styles.h2, isUser ? styles.textUser : styles.h2Assistant]}>
            {renderInlineTokens(trimmed.slice(3), `h2-${i}`, isUser)}
          </Text>
        );
        continue;
      }
      if (trimmed.startsWith('### ')) {
        elements.push(
          <Text key={`h3-${i}`} style={[styles.h3, isUser ? styles.textUser : styles.h3Assistant]}>
            {renderInlineTokens(trimmed.slice(4), `h3-${i}`, isUser)}
          </Text>
        );
        continue;
      }
      if (trimmed.startsWith('#### ')) {
        elements.push(
          <Text key={`h4-${i}`} style={[styles.h4, isUser ? styles.textUser : styles.h4Assistant]}>
            {renderInlineTokens(trimmed.slice(5), `h4-${i}`, isUser)}
          </Text>
        );
        continue;
      }

      // 5. Blockquote: > quote
      if (trimmed.startsWith('> ') || trimmed === '>') {
        elements.push(
          <View
            key={`quote-${i}`}
            style={[styles.blockquote, isUser ? styles.blockquoteUser : styles.blockquoteAssistant]}
          >
            <Text style={styles.blockquoteText}>
              {renderInlineTokens(trimmed.slice(2).trim(), `quote-${i}`, isUser)}
            </Text>
          </View>
        );
        continue;
      }

      // 6. Numbered list: "1. Item"
      const numberMatch = line.match(/^(\s*)(\d+)\.\s+(.*)$/);
      if (numberMatch) {
        const indentLevel = Math.floor(numberMatch[1].length / 2);
        const numberStr = numberMatch[2];
        const itemContent = numberMatch[3];

        elements.push(
          <View
            key={`num-${i}`}
            style={[styles.listRow, { paddingLeft: indentLevel * 14 }]}
          >
            <Text
              style={[
                styles.listPrefixNumber,
                isUser ? styles.textUser : styles.listPrefixNumberAssistant,
              ]}
            >
              {numberStr}.
            </Text>
            <Text style={[styles.listContentText, baseStyle]}>
              {renderInlineTokens(itemContent, `num-item-${i}`, isUser, baseStyle)}
            </Text>
          </View>
        );
        continue;
      }

      // 7. Bullet list: "* Item", "- Item", "+ Item"
      const bulletMatch = line.match(/^(\s*)[*+-]\s+(.*)$/);
      if (bulletMatch) {
        const indentLevel = Math.floor(bulletMatch[1].length / 2);
        const itemContent = bulletMatch[2];

        elements.push(
          <View
            key={`bullet-${i}`}
            style={[styles.listRow, { paddingLeft: indentLevel * 14 }]}
          >
            <Text
              style={[
                styles.listPrefixBullet,
                isUser ? styles.textUser : styles.listPrefixBulletAssistant,
              ]}
            >
              •
            </Text>
            <Text style={[styles.listContentText, baseStyle]}>
              {renderInlineTokens(itemContent, `bullet-item-${i}`, isUser, baseStyle)}
            </Text>
          </View>
        );
        continue;
      }

      // 8. Normal Paragraph Line
      elements.push(
        <Text key={`p-${i}`} style={[styles.paragraph, baseStyle]}>
          {renderInlineTokens(line, `p-${i}`, isUser, baseStyle)}
        </Text>
      );
    }

    // Flush any open code block
    if (inCodeBlock && codeBuffer.length > 0) {
      elements.push(
        <View key={`code-${codeBlockIndex}`} style={styles.codeBlock}>
          <Text style={styles.codeBlockText}>{codeBuffer.join('\n')}</Text>
        </View>
      );
    }

    return <View style={styles.container}>{elements}</View>;
  }
);

const styles = StyleSheet.create({
  container: {
    width: '100%',
  },
  textUser: {
    color: '#FFFFFF',
  },
  textAssistant: {
    color: '#1E293B',
    lineHeight: 22,
  },
  textAssistantBold: {
    color: '#0F172A',
  },
  paragraph: {
    fontSize: 15,
    lineHeight: 22,
    marginVertical: 2,
  },
  lineSpacer: {
    height: 8,
  },
  h1: {
    fontSize: 20,
    fontWeight: '700',
    marginTop: 10,
    marginBottom: 4,
    lineHeight: 26,
  },
  h1Assistant: {
    color: '#0F172A',
  },
  h2: {
    fontSize: 18,
    fontWeight: '700',
    marginTop: 8,
    marginBottom: 4,
    lineHeight: 24,
  },
  h2Assistant: {
    color: '#0F172A',
  },
  h3: {
    fontSize: 16,
    fontWeight: '700',
    marginTop: 8,
    marginBottom: 4,
    lineHeight: 22,
  },
  h3Assistant: {
    color: '#0F172A',
  },
  h4: {
    fontSize: 15,
    fontWeight: '700',
    marginTop: 6,
    marginBottom: 2,
    lineHeight: 20,
  },
  h4Assistant: {
    color: '#1E293B',
  },
  divider: {
    height: 1,
    marginVertical: 10,
    width: '100%',
  },
  dividerAssistant: {
    backgroundColor: '#E2E8F0',
  },
  dividerUser: {
    backgroundColor: 'rgba(255, 255, 255, 0.25)',
  },
  listRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    marginVertical: 2,
    paddingRight: 8,
  },
  listPrefixBullet: {
    fontSize: 15,
    lineHeight: 22,
    marginRight: 8,
    width: 12,
    textAlign: 'center',
  },
  listPrefixBulletAssistant: {
    color: '#64748B',
  },
  listPrefixNumber: {
    fontSize: 14,
    lineHeight: 22,
    marginRight: 6,
    minWidth: 18,
    fontWeight: '600',
  },
  listPrefixNumberAssistant: {
    color: '#475569',
  },
  listContentText: {
    flex: 1,
    fontSize: 15,
    lineHeight: 22,
  },
  inlineCode: {
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
    fontSize: 13,
    paddingHorizontal: 5,
    paddingVertical: 1,
    borderRadius: 4,
  },
  inlineCodeAssistant: {
    backgroundColor: '#F1F5F9',
    color: '#0F172A',
  },
  inlineCodeUser: {
    backgroundColor: 'rgba(255, 255, 255, 0.25)',
    color: '#FFFFFF',
  },
  codeBlock: {
    backgroundColor: '#0F172A',
    borderRadius: 8,
    padding: 12,
    marginVertical: 6,
  },
  codeBlockText: {
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
    fontSize: 13,
    color: '#F8FAFC',
    lineHeight: 18,
  },
  blockquote: {
    borderLeftWidth: 3,
    paddingLeft: 10,
    marginVertical: 4,
  },
  blockquoteAssistant: {
    borderLeftColor: '#94A3B8',
  },
  blockquoteUser: {
    borderLeftColor: 'rgba(255, 255, 255, 0.5)',
  },
  blockquoteText: {
    fontStyle: 'italic',
    fontSize: 14,
    lineHeight: 20,
    color: '#475569',
  },
});
