import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import Markdown from './components/Markdown';

afterEach(cleanup);

describe('Markdown', () => {
  it('escapes script tags and inline event handlers', () => {
    const { container } = render(
      <Markdown source={'<script>window.__xss = true</script><img src="x" onerror="window.__xss = true"><p>safe text</p>'} />,
    );
    expect(container.querySelector('script')).toBeNull();
    const image = container.querySelector('img');
    expect(image).not.toBeNull();
    expect(image?.getAttribute('onerror')).toBeNull();
    expect(container.textContent).toContain('safe text');
  });

  it('renders a fenced block as a card with a language label, a copy button and highlight classes', () => {
    const { container } = render(<Markdown source={'```ts\nconst answer = 42;\n```'} />);
    const block = container.querySelector('.code-block') as HTMLElement;
    expect(block).not.toBeNull();
    expect(block.querySelector('.code-block-lang')?.textContent).toBe('ts');
    expect(block.querySelector('.code-block-path')).toBeNull();
    expect(container.querySelector('code.hljs')).not.toBeNull();
    expect(screen.getByLabelText('Copy code')).toBeTruthy();
    expect(container.querySelector('.markdown > pre')).toBeNull();
  });

  it('reads a path from the info string and shows it in the header', () => {
    const { container } = render(<Markdown source={'```ts src/middleware/auth.ts\nexport const a = 1;\n```'} />);
    expect(container.querySelector('.code-block-path')?.textContent).toBe('src/middleware/auth.ts');
    expect(container.querySelector('.code-block-lang')?.textContent).toBe('ts');
    // No handlers: a fenced path alone never grows a footer.
    expect(screen.queryByRole('button', { name: 'Apply' })).toBeNull();
  });

  it('shows Apply, View diff and Reject for a fenced path when the reply can act on it, and Reject hides them', () => {
    const onApply = vi.fn();
    const onViewDiff = vi.fn();
    const onDismiss = vi.fn();
    const { container, rerender } = render(
      <Markdown
        source={'```python app/main.py\nprint(1)\n```'}
        onApplyCode={onApply}
        onViewDiff={onViewDiff}
        onDismissFooter={onDismiss}
      />,
    );
    expect(container.querySelector('.code-block-path')?.textContent).toBe('app/main.py');
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    expect(onApply).toHaveBeenCalledWith('app/main.py', 'print(1)', 'python');
    fireEvent.click(screen.getByRole('button', { name: 'View diff' }));
    expect(onViewDiff).toHaveBeenCalledWith('app/main.py', 'print(1)');
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }));
    expect(onDismiss).toHaveBeenCalledWith('app/main.py#0');

    rerender(
      <Markdown
        source={'```python app/main.py\nprint(1)\n```'}
        onApplyCode={onApply}
        onViewDiff={onViewDiff}
        onDismissFooter={onDismiss}
        dismissedFooters={['app/main.py#0']}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Apply' })).toBeNull();
    expect(screen.getByLabelText('Copy code')).toBeTruthy();
  });

  it('shows +/- counts for a path when edit tools reported them', () => {
    const { container } = render(
      <Markdown
        source={'```ts src/a.ts\nconst a = 2;\n```\n\n```ts src/b.ts\nconst b = 2;\n```'}
        diffCounts={{ 'src/a.ts': { added: 3, removed: 1 } }}
      />,
    );
    const blocks = container.querySelectorAll('.code-block');
    expect(blocks[0]?.querySelector('.code-block-counts')?.textContent).toBe('+3−1');
    expect(blocks[1]?.querySelector('.code-block-counts')).toBeNull();
  });

  it('keeps prose and several blocks in document order', () => {
    const { container } = render(<Markdown source={'before\n\n```js\n1\n```\n\nmiddle\n\n```js\n2\n```\n\nafter'} />);
    const markdown = container.querySelector('.markdown') as HTMLElement;
    const order = Array.from(markdown.children).map((child) =>
      child.classList.contains('code-block')
        ? `code:${child.querySelector('code')?.textContent}`
        : `text:${child.textContent?.trim()}`,
    );
    expect(order).toEqual(['text:before', 'code:1', 'text:middle', 'code:2', 'text:after']);
  });

  it('escapes HTML inside a fence, highlighted or not', () => {
    const source =
      '<script>window.__xss = true</script>\n\n```html\n<img src=x onerror="window.__xss = true">\n```\n\n```\n<script>window.__xss = true</script>\n```';
    const { container } = render(<Markdown source={source} />);
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('.code-block img')).toBeNull();
    const codes = container.querySelectorAll('.code-block-body code');
    expect(codes[0]?.textContent).toContain('<img src=x onerror="window.__xss = true">');
    expect(codes[1]?.textContent).toContain('<script>window.__xss = true</script>');
    expect(codes[1]?.classList.contains('hljs')).toBe(false);
  });

  it('shows the raw text while streaming and highlights once done', () => {
    const { container, rerender } = render(<Markdown source={'```ts\nconst a = 1;\n```'} streaming />);
    expect(container.querySelector('code.hljs')).toBeNull();
    rerender(<Markdown source={'```ts\nconst a = 1;\n```'} />);
    expect(container.querySelector('code.hljs')).not.toBeNull();
  });
});
