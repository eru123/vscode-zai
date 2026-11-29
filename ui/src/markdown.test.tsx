import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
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

  it('adds a language label, a copy button and highlight classes', () => {
    const { container } = render(<Markdown source={'```ts\nconst answer = 42;\n```'} />);
    const pre = container.querySelector('pre');
    expect(pre).not.toBeNull();
    expect(pre?.querySelector('.code-header')).not.toBeNull();
    expect(pre?.querySelector('.code-lang')?.textContent).toBe('ts');
    expect(container.querySelector('code')?.classList.contains('hljs')).toBe(true);
    expect(screen.getByLabelText('Copy code')).toBeTruthy();
  });
});
