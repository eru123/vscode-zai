import { describe, expect, it } from 'vitest';
import type { ToolCallRecord } from '../../src/chat/types';
import {
  formatShortTime,
  looksLikePath,
  parseFenceInfo,
  summarizeToolGroup,
  toolKind,
  usageTone,
} from './lib/format';
import { diffCountsFromCalls, layoutBlocks } from './components/AssistantMessageView';

const call = (id: string, name: string, path?: string, status: ToolCallRecord['status'] = 'done'): ToolCallRecord => ({
  id,
  name,
  args: path ? JSON.stringify({ path }) : '{}',
  status,
});

describe('tool groups', () => {
  it('classifies tools into buckets', () => {
    expect(toolKind('read_file')).toBe('read');
    expect(toolKind('list_dir')).toBe('read');
    expect(toolKind('get_open_files')).toBe('read');
    expect(toolKind('grep')).toBe('search');
    expect(toolKind('codebase_search')).toBe('search');
    expect(toolKind('edit_file')).toBe('edit');
    expect(toolKind('write_file')).toBe('edit');
    expect(toolKind('run_command')).toBe('command');
    expect(toolKind('web_search')).toBe('web');
    expect(toolKind('web_fetch')).toBe('web');
    expect(toolKind('ask_user')).toBe('other');
  });

  it('summarizes reads, searches, edits, commands and web lookups in order of first appearance', () => {
    const summary = summarizeToolGroup([
      call('1', 'read_file', 'a.ts'),
      call('2', 'read_file', 'b.ts'),
      call('3', 'list_dir', 'src'),
      call('4', 'get_symbols', 'a.ts'),
      call('5', 'edit_file', 'a.ts'),
      call('6', 'run_command'),
      call('7', 'web_search'),
    ]);
    expect(summary).toEqual({ text: 'Read 3 files, searched 1 symbol, Edited 1 file, Ran 1 command, Searched the web 1 time', failed: 0, running: false });
  });

  it('counts plain searches as searches and collapses repeated reads of one file', () => {
    const summary = summarizeToolGroup([
      call('1', 'read_file', 'a.ts'),
      call('2', 'read_file', 'a.ts'),
      call('3', 'grep', 'TODO'),
      call('4', 'glob', '*.ts'),
    ]);
    expect(summary.text).toBe('Read 1 file, searched 2 times');
    expect(summary.running).toBe(false);
  });

  it('mixes symbol searches with other searches explicitly', () => {
    const summary = summarizeToolGroup([call('1', 'get_symbols'), call('2', 'grep', 'x'), call('3', 'codebase_search')]);
    expect(summary.text).toBe('searched 3 times, 2 symbols');
  });

  it('reports failed and running steps', () => {
    const summary = summarizeToolGroup([
      call('1', 'read_file', 'a.ts'),
      call('2', 'run_command', undefined, 'error'),
      call('3', 'web_read', undefined, 'running'),
    ]);
    expect(summary.failed).toBe(1);
    expect(summary.running).toBe(true);
    expect(summary.text).toBe('Read 1 file, Ran 1 command, Searched the web 1 time');
  });

  it('falls back to counting steps for unknown tools', () => {
    expect(summarizeToolGroup([call('1', 'ask_user'), call('2', 'todo')]).text).toBe('2 steps');
  });

  it('lays a reply out as blocks, merging tool calls with no prose between them', () => {
    const blocks = layoutBlocks(
      [
        { text: '', reasoning: 'hmm', toolCalls: [] },
        { text: '', reasoning: '', toolCalls: [call('1', 'read_file')] },
        { text: '', reasoning: '', toolCalls: [call('2', 'grep')] },
        { text: 'Found it', toolCalls: [] },
        { text: '', toolCalls: [call('3', 'edit_file')] },
        { text: '', toolCalls: [] },
      ],
      true,
    );
    expect(blocks.map((block) => block.kind)).toEqual(['thinking', 'tools', 'text', 'tools', 'waiting']);
    expect(blocks[1]?.kind === 'tools' && blocks[1].calls).toHaveLength(2);
    // Only the newest empty step can be the one being waited on.
    expect(layoutBlocks([{ text: '', toolCalls: [] }], false).map((block) => block.kind)).toEqual([]);
  });

  it('counts added and removed lines per file from edit diffs', () => {
    const counts = diffCountsFromCalls([
      {
        id: 'e1',
        name: 'edit_file',
        args: '{}',
        status: 'done',
        details: { files: ['src/a.ts', 'src/b.ts'], diffs: { 'src/a.ts': '+a\n-a\n context', 'src/b.ts': '+++ b\n-b' }, added: 2, removed: 2 },
      },
      { id: 'w1', name: 'write_file', args: '{}', status: 'done', details: { path: 'new.ts', added: 4, removed: 0 } },
      { id: 'r1', name: 'read_file', args: '{}', status: 'done', details: { path: 'x.ts', added: 99 } },
    ]);
    expect(counts).toEqual({
      'src/a.ts': { added: 1, removed: 1 },
      'src/b.ts': { added: 0, removed: 1 },
      'new.ts': { added: 4, removed: 0 },
    });
  });
});

describe('fence info strings', () => {
  it('tells a path from a language', () => {
    expect(looksLikePath('src/a.ts')).toBe(true);
    expect(looksLikePath('a.ts')).toBe(true);
    expect(looksLikePath('./x.py')).toBe(true);
    expect(looksLikePath('typescript')).toBe(false);
    expect(looksLikePath('c++')).toBe(false);
  });

  it('parses language and path, dropping line ranges', () => {
    expect(parseFenceInfo('ts src/middleware/auth.ts')).toEqual({ language: 'ts', path: 'src/middleware/auth.ts' });
    expect(parseFenceInfo('src/middleware/auth.ts')).toEqual({ language: '', path: 'src/middleware/auth.ts' });
    expect(parseFenceInfo('ts')).toEqual({ language: 'ts', path: undefined });
    expect(parseFenceInfo('')).toEqual({ language: '', path: undefined });
    expect(parseFenceInfo(undefined)).toEqual({ language: '', path: undefined });
    expect(parseFenceInfo('python app/main.py:12')).toEqual({ language: 'python', path: 'app/main.py' });
    expect(parseFenceInfo('js App.tsx#L5-L20')).toEqual({ language: 'js', path: 'App.tsx' });
  });
});

describe('usage tone', () => {
  it('warns from 75% and turns to danger above 90%', () => {
    expect(usageTone(10)).toBe('normal');
    expect(usageTone(74.9)).toBe('normal');
    expect(usageTone(75)).toBe('warning');
    expect(usageTone(90)).toBe('warning');
    expect(usageTone(90.1)).toBe('danger');
  });
});

describe('formatShortTime', () => {
  it('reads now, minutes, hours, Yesterday, weekday, then a date', () => {
    const now = new Date(2026, 10, 29, 15, 0, 0).getTime(); // Sun 29 Nov 2026, 15:00
    expect(formatShortTime(now - 20_000, now)).toBe('now');
    expect(formatShortTime(now - 5 * 60_000, now)).toBe('5m');
    expect(formatShortTime(now - 2 * 3_600_000, now)).toBe('2h');
    // 11pm yesterday is still "Yesterday" at 3am, not "4h".
    expect(formatShortTime(new Date(2026, 10, 28, 23, 0, 0).getTime(), new Date(2026, 10, 29, 3, 0, 0).getTime())).toBe(
      'Yesterday',
    );
    expect(formatShortTime(new Date(2026, 10, 27, 9, 0, 0).getTime(), now)).toBe('Fri');
    expect(formatShortTime(new Date(2026, 10, 20, 9, 0, 0).getTime(), now)).toBe('Nov 20');
  });
});
