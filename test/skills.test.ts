import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_SKILLS,
  NO_DESCRIPTION,
  SkillRegistry,
  discoverSkills,
  isValidSkillName,
  parseSkillDocument,
  skillsPromptSection,
  type SkillDeps,
} from '../src/harness/skills';

const PROJECT = '/ws/.zai/skills';
const USER = '/home/u/.agents/skills';

/** An in-memory skills tree: directories hold entry names, files hold text. */
class FakeSkillFs {
  readonly dirs = new Map<string, string[]>();
  readonly files = new Map<string, string>();
  readonly reads: string[] = [];

  dir(path: string): this {
    if (!this.dirs.has(path)) {
      this.dirs.set(path, []);
    }
    return this;
  }

  entry(dir: string, name: string): this {
    this.dir(dir).dirs.get(dir)!.push(name);
    return this;
  }

  skill(dir: string, folder: string, doc: string): this {
    this.entry(dir, folder);
    this.files.set(`${dir}/${folder}/SKILL.md`, doc);
    return this;
  }

  listDir = async (path: string): Promise<string[]> => {
    const entries = this.dirs.get(path);
    if (!entries) {
      throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
    }
    return [...entries];
  };

  readFile = async (path: string): Promise<string> => {
    this.reads.push(path);
    const text = this.files.get(path);
    if (text === undefined) {
      throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
    }
    return text;
  };

  deps(): SkillDeps {
    return { readFile: this.readFile, listDir: this.listDir };
  }
}

const full = (name: string, description: string, body = 'Do the thing.'): string =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`;

test('parseSkillDocument reads name, description and the body after the frontmatter', () => {
  const doc = parseSkillDocument(full('deploy', 'Ship it safely', '# Deploy\n\n1. Push'));
  assert.equal(doc.name, 'deploy');
  assert.equal(doc.description, 'Ship it safely');
  assert.equal(doc.body, '# Deploy\n\n1. Push');
});

test('parseSkillDocument handles CRLF, quotes, and files without frontmatter', () => {
  const crlf = parseSkillDocument('---\r\nname: x\r\ndescription: "Quoted"\r\n---\r\nBody line\r\n');
  assert.equal(crlf.name, 'x');
  assert.equal(crlf.description, 'Quoted');
  assert.equal(crlf.body, 'Body line');

  const single = parseSkillDocument("---\nname: 'quoted-name'\n---\nB");
  assert.equal(single.name, 'quoted-name');

  const plain = parseSkillDocument('Just a body, no header');
  assert.equal(plain.name, undefined);
  assert.equal(plain.description, undefined);
  assert.equal(plain.body, 'Just a body, no header');

  // An opening `---` with no closing one is not frontmatter.
  const unclosed = parseSkillDocument('---\nname: x\nstill body');
  assert.equal(unclosed.name, undefined);
  assert.equal(unclosed.body, '---\nname: x\nstill body');

  // A YAML block scalar is not a description; the fallback applies later.
  const block = parseSkillDocument('---\nname: x\ndescription: >\n  long text\n---\nB');
  assert.equal(block.description, undefined);
});

test('discoverSkills finds <folder>/SKILL.md, with folder-name and no-description fallbacks', async () => {
  const fs = new FakeSkillFs()
    .skill(PROJECT, 'deploy', full('deploy', 'Ship it safely', '# Deploy'))
    .skill(PROJECT, 'review', 'No frontmatter here, just instructions.')
    .skill(PROJECT, 'notes', '---\nname: notes\n---\nTake notes.')
    .entry(PROJECT, 'README.md')
    .entry(PROJECT, 'empty-folder')
    .skill(USER, 'git', full('git', 'Commit things'));

  const result = await discoverSkills(
    [
      { label: 'project', dir: PROJECT },
      { label: 'user', dir: USER },
    ],
    fs.deps()
  );

  assert.deepEqual(
    result.skills.map((skill) => [skill.name, skill.description, skill.label]),
    [
      ['deploy', 'Ship it safely', 'project'],
      ['notes', NO_DESCRIPTION, 'project'],
      ['review', NO_DESCRIPTION, 'project'],
      ['git', 'Commit things', 'user'],
    ]
  );
  assert.equal(result.skills[0].path, `${PROJECT}/deploy/SKILL.md`);
  // Entries without a SKILL.md are not skills and not errors.
  assert.deepEqual(result.errors, []);
});

test('discoverSkills refuses names that could escape the folder and reports them', async () => {
  const fs = new FakeSkillFs()
    .skill(PROJECT, 'evil', '---\nname: ../x\ndescription: nope\n---\nBody')
    .skill(PROJECT, 'dots', '---\nname: ..\n---\nBody');

  const result = await discoverSkills([{ label: 'project', dir: PROJECT }], fs.deps());

  assert.deepEqual(result.skills, []);
  assert.equal(result.errors.length, 2);
  assert.ok(result.errors.some((error) => /"..\/x" is not allowed/.test(error)), result.errors.join('\n'));
  assert.ok(result.errors.some((error) => /name "\.\." is not allowed/.test(error)), result.errors.join('\n'));
});

test('isValidSkillName accepts letters, digits, _, ., - and nothing that looks like a path', () => {
  assert.equal(isValidSkillName('deploy'), true);
  assert.equal(isValidSkillName('ok-name_1.2'), true);
  assert.equal(isValidSkillName('a'.repeat(64)), true);
  assert.equal(isValidSkillName('a'.repeat(65)), false);
  assert.equal(isValidSkillName(''), false);
  assert.equal(isValidSkillName('../x'), false);
  assert.equal(isValidSkillName('a/b'), false);
  assert.equal(isValidSkillName('..'), false);
  assert.equal(isValidSkillName('.'), false);
  assert.equal(isValidSkillName('with space'), false);
});

test('discoverSkills caps the listing at 60 skills', async () => {
  const fs = new FakeSkillFs();
  for (let i = 0; i < 70; i += 1) {
    fs.skill(PROJECT, `s${String(i).padStart(2, '0')}`, full(`s${i}`, `Skill ${i}`));
  }
  const result = await discoverSkills([{ label: 'project', dir: PROJECT }], fs.deps());

  assert.equal(result.skills.length, 60);
  assert.equal(result.skills[0].name, 's0');
  assert.equal(result.skills[59].name, 's59');
  assert.equal(MAX_SKILLS, 60);
});

test('a project skill shadows a user skill of the same name', async () => {
  const fs = new FakeSkillFs()
    .skill(PROJECT, 'git', full('git', 'Project git'))
    .skill(USER, 'git', full('git', 'User git'));

  const result = await discoverSkills(
    [
      { label: 'project', dir: PROJECT },
      { label: 'user', dir: USER },
    ],
    fs.deps()
  );

  assert.equal(result.skills.length, 1);
  assert.equal(result.skills[0].path, `${PROJECT}/git/SKILL.md`);
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /duplicates the project one/);
});

test('a folder that cannot be listed is an error, and does not hide the other folders', async () => {
  const fs = new FakeSkillFs().skill(USER, 'git', full('git', 'Commit things'));
  const result = await discoverSkills(
    [
      { label: 'project', dir: PROJECT },
      { label: 'user', dir: USER },
    ],
    fs.deps()
  );

  assert.deepEqual(result.skills.map((skill) => skill.name), ['git']);
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /could not list skills/);
});

test('a SKILL.md that fails to read for a reason other than being absent is an error', async () => {
  const fs = new FakeSkillFs().skill(PROJECT, 'locked', full('locked', 'Cannot read'));
  const deps = fs.deps();
  deps.readFile = async (path: string) => {
    throw Object.assign(new Error(`EACCES: ${path}`), { code: 'EACCES' });
  };

  const result = await discoverSkills([{ label: 'project', dir: PROJECT }], deps);

  assert.deepEqual(result.skills, []);
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /could not read: EACCES/);
});

test('SkillRegistry.load returns the body without frontmatter and is idempotent in load order', async () => {
  const fs = new FakeSkillFs()
    .skill(PROJECT, 'deploy', full('deploy', 'Ship it', '# Deploy\n\n1. Push'))
    .skill(PROJECT, 'review', 'Review the diff.');
  const discovered = await discoverSkills([{ label: 'project', dir: PROJECT }], fs.deps());
  const registry = new SkillRegistry(discovered.skills, fs.readFile);

  assert.deepEqual(registry.list(), [
    { name: 'deploy', description: 'Ship it' },
    { name: 'review', description: NO_DESCRIPTION },
  ]);
  assert.deepEqual(registry.loaded(), []);

  fs.reads.length = 0;
  const first = await registry.load('deploy');
  assert.deepEqual(first, { name: 'deploy', body: '# Deploy\n\n1. Push' });
  assert.deepEqual(registry.loaded(), ['deploy']);
  // It read the discovered path, not something derived from the name.
  assert.deepEqual(fs.reads, [`${PROJECT}/deploy/SKILL.md`]);

  await registry.load('deploy');
  assert.deepEqual(registry.loaded(), ['deploy'], 'a second load does not repeat the name');

  await registry.load('review');
  await registry.load('deploy');
  assert.deepEqual(registry.loaded(), ['deploy', 'review'], 'load order is first-load order');

  assert.equal(await registry.load('missing'), undefined);
  assert.deepEqual(registry.loaded(), ['deploy', 'review']);
});

test('SkillRegistry.load only accepts discovered names, never paths', async () => {
  const fs = new FakeSkillFs().skill(PROJECT, 'deploy', full('deploy', 'Ship it'));
  const discovered = await discoverSkills([{ label: 'project', dir: PROJECT }], fs.deps());
  const registry = new SkillRegistry(discovered.skills, fs.readFile);
  fs.reads.length = 0;

  for (const bad of ['../deploy', '..', '.', '/etc/passwd', 'deploy/SKILL.md', 'deploy/../deploy', '']) {
    assert.equal(await registry.load(bad), undefined, `load(${JSON.stringify(bad)})`);
  }
  assert.deepEqual(fs.reads, [], 'no file is read for a refused name');
  assert.deepEqual(registry.loaded(), []);
});

test('SkillRegistry.discover builds a registry from folders and readers in one step', async () => {
  const fs = new FakeSkillFs()
    .skill(PROJECT, 'deploy', full('deploy', 'Ship it', 'Body'))
    .skill(USER, 'git', full('git', 'Commit things'));
  const registry = await SkillRegistry.discover(
    [
      { label: 'project', dir: PROJECT },
      { label: 'user', dir: USER },
    ],
    fs.deps()
  );

  assert.deepEqual(registry.list().map((skill) => skill.name), ['deploy', 'git']);
  assert.deepEqual(await registry.load('git'), { name: 'git', body: 'Do the thing.' });
  assert.deepEqual(registry.loaded(), ['git']);
});

test('skillsPromptSection lists skills, the loaded ones, and points at load_skill', () => {
  const section = skillsPromptSection(
    [
      { name: 'deploy', description: 'Ship it' },
      { name: 'review', description: 'no description' },
    ],
    ['deploy']
  );
  const lines = section.split('\n');
  assert.equal(lines[0], '## Skills');
  assert.match(lines[1], /load_skill/);
  assert.match(lines[1], /before relying on it/);
  assert.deepEqual(lines.slice(2), ['- deploy: Ship it', '- review: no description', 'Loaded skills: deploy']);
});

test('skillsPromptSection joins the loaded list, omits it when empty, and is empty without skills', () => {
  const skills = [{ name: 'a', description: 'A' }];
  assert.equal(
    skillsPromptSection(skills, ['a', 'b']).split('\n').at(-1),
    'Loaded skills: a,b'
  );
  assert.equal(skillsPromptSection(skills, []).includes('Loaded skills'), false);
  assert.equal(skillsPromptSection([], ['a']), '');
});

test('skillsPromptSection shows at most 60 skills', () => {
  const many = Array.from({ length: 100 }, (_, i) => ({ name: `s${i}`, description: `Skill ${i}` }));
  const section = skillsPromptSection(many, []);
  const listed = section.split('\n').filter((line) => line.startsWith('- '));
  assert.equal(listed.length, 60);
  assert.equal(section.includes('- s60:'), false);
});
