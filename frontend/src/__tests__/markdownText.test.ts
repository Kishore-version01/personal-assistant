import React from 'react';
import { MarkdownText } from '../components/MarkdownText';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { renderToStaticMarkup } = require('react-dom/server');

describe('MarkdownText Component', () => {
  it('renders plain text when no markdown is present', () => {
    const html = renderToStaticMarkup(
      React.createElement(MarkdownText, { content: 'Hello world', isUser: false })
    );
    expect(html).toContain('Hello world');
  });

  it('renders inline bold text correctly', () => {
    const html = renderToStaticMarkup(
      React.createElement(MarkdownText, {
        content: 'This is **important** information',
        isUser: false,
      })
    );
    expect(html).toContain('important');
    expect(html).not.toContain('**');
  });

  it('renders inline italic and inline code', () => {
    const html = renderToStaticMarkup(
      React.createElement(MarkdownText, {
        content: 'Use `git commit` to *save* changes',
        isUser: false,
      })
    );
    expect(html).toContain('git commit');
    expect(html).toContain('save');
    expect(html).not.toContain('`');
    expect(html).not.toContain('*save*');
  });

  it('renders headings (H1, H2, H3)', () => {
    const html = renderToStaticMarkup(
      React.createElement(MarkdownText, {
        content: '# Main Header\n## Subheader\n### Section title',
        isUser: false,
      })
    );
    expect(html).toContain('Main Header');
    expect(html).toContain('Subheader');
    expect(html).toContain('Section title');
    expect(html).not.toContain('# Main');
    expect(html).not.toContain('## Sub');
    expect(html).not.toContain('### Section');
  });

  it('renders bullet lists and numbered lists', () => {
    const html = renderToStaticMarkup(
      React.createElement(MarkdownText, {
        content: '* Bullet one\n* Bullet two\n1. Numbered item\n2. Another item',
        isUser: false,
      })
    );
    expect(html).toContain('Bullet one');
    expect(html).toContain('Bullet two');
    expect(html).toContain('Numbered item');
    expect(html).toContain('Another item');
    expect(html).toContain('•');
    expect(html).toContain('1.');
    expect(html).toContain('2.');
  });

  it('renders horizontal divider rule', () => {
    const html = renderToStaticMarkup(
      React.createElement(MarkdownText, {
        content: 'Above\n---\nBelow',
        isUser: false,
      })
    );
    expect(html).toContain('Above');
    expect(html).toContain('Below');
    expect(html).not.toContain('---');
  });

  it('renders fenced code blocks', () => {
    const html = renderToStaticMarkup(
      React.createElement(MarkdownText, {
        content: '```\nconst x = 42;\nconsole.log(x);\n```',
        isUser: false,
      })
    );
    expect(html).toContain('const x = 42;');
    expect(html).toContain('console.log(x);');
    expect(html).not.toContain('```');
  });

  it('renders for user bubble with user styling', () => {
    const html = renderToStaticMarkup(
      React.createElement(MarkdownText, {
        content: 'Can you explain **gravity**?',
        isUser: true,
      })
    );
    expect(html).toContain('Can you explain');
    expect(html).toContain('gravity');
  });
});
