import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import test from 'node:test';
import { File } from '../src/node_utility/File';
import { UvprojEditor } from '../src/core/UvprojEditor';

const fixture = `<?xml version="1.0"?>
<Project><Targets>
  <Target><TargetName>ARM</TargetName><TargetOption><OtherOptions><IncludePath>do-not-edit</IncludePath></OtherOptions><TargetArmAds><Cads><VariousControls><IncludePath>Inc;Lib</IncludePath></VariousControls></Cads></TargetArmAds></TargetOption><Groups><Group><GroupName>Main</GroupName><Files><File><FileName>a.c</FileName><FileType>1</FileType><FilePath>a.c</FilePath></File></Files></Group></Groups></Target>
  <Target><TargetName>C51</TargetName><TargetOption><Target51><C51><VariousControls><IncludePath>Old</IncludePath></VariousControls></C51></Target51></TargetOption><Groups></Groups></Target>
</Targets><Unrelated>must stay untouched</Unrelated></Project>`;

test('edits only the selected target groups and include paths', () => {
    const directory = mkdtempSync(join(tmpdir(), 'keil-assistant-test-'));
    const projectPath = join(directory, 'demo.uvproj');
    const sourcePath = join(directory, 'b.c');
    const externalDirectory = mkdtempSync(join(tmpdir(), 'keil-assistant-external-'));
    const externalSourcePath = join(externalDirectory, 'external.c');
    writeFileSync(projectPath, fixture);
    writeFileSync(sourcePath, '');
    writeFileSync(externalSourcePath, '');

    try {
        const editor = new UvprojEditor(new File(projectPath));
        editor.createGroup('ARM', 'Drivers');
        editor.renameGroup('ARM', 'Drivers', 'HAL');
        editor.addFiles('ARM', 'HAL', [sourcePath]);
        editor.addFiles('ARM', 'HAL', [externalSourcePath]);
        editor.moveFile('ARM', 'HAL', 'Main', 'b.c');
        editor.removeFile('ARM', 'Main', 'a.c');
        editor.setIncludePaths('ARM', ['New Inc', 'Lib']);
        editor.createGroup('C51', 'Startup');
        editor.setIncludePaths('C51', []);

        const result = readFileSync(projectPath, 'utf8');
        assert.match(result, /<FileName>b\.c<\/FileName>/);
        assert.doesNotMatch(result, /<FileOption>/);
        assert.match(result, /<FilePath>\.\\b\.c<\/FilePath>/);
        const externalProjectPath = relative(directory, externalSourcePath);
        assert.match(result, new RegExp(`<FilePath>${externalProjectPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}<\\/FilePath>`));
        assert.doesNotMatch(result, /<FileName>a\.c<\/FileName>/);
        assert.match(result, /<IncludePath>New Inc;Lib<\/IncludePath><\/VariousControls>/);
        assert.match(result, /<OtherOptions><IncludePath>do-not-edit<\/IncludePath><\/OtherOptions>/);
        assert.match(result, /<TargetName>C51<\/TargetName>[\s\S]*?<IncludePath><\/IncludePath>/);
        assert.match(result, /<GroupName>Startup<\/GroupName>/);
        assert.match(result, /<Unrelated>must stay untouched<\/Unrelated>/);
    } finally {
        rmSync(directory, { recursive: true, force: true });
        rmSync(externalDirectory, { recursive: true, force: true });
    }
});

test('edits groups and include paths in a .uvprojx project', () => {
    const directory = mkdtempSync(join(tmpdir(), 'keil-assistant-test-'));
    const projectPath = join(directory, 'demo.uvprojx');
    writeFileSync(projectPath, fixture);

    try {
        const editor = new UvprojEditor(new File(projectPath));
        editor.createGroup('ARM', 'Drivers');
        editor.setIncludePaths('ARM', ['Core/Inc', 'Drivers/Inc']);

        const result = readFileSync(projectPath, 'utf8');
        assert.match(result, /<GroupName>Drivers<\/GroupName>/);
        assert.match(result, /<IncludePath>Core\/Inc;Drivers\/Inc<\/IncludePath>/);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test('rejects duplicate group names', () => {
    const directory = mkdtempSync(join(tmpdir(), 'keil-assistant-test-'));
    const projectPath = join(directory, 'demo.uvproj');
    writeFileSync(projectPath, fixture);
    try {
        const editor = new UvprojEditor(new File(projectPath));
        assert.throws(() => editor.createGroup('ARM', 'Main'), /already exists/);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test('does not write an empty Files element for a new group', () => {
    const directory = mkdtempSync(join(tmpdir(), 'keil-assistant-test-'));
    const projectPath = join(directory, 'demo.uvproj');
    writeFileSync(projectPath, fixture);
    try {
        new UvprojEditor(new File(projectPath)).createGroup('ARM', 'New Group');
        const result = readFileSync(projectPath, 'utf8');
        assert.match(result, /<Group>\s*<GroupName>New Group<\/GroupName>\s*<\/Group>/);
        assert.doesNotMatch(result, /<GroupName>New Group<\/GroupName>\s*<Files>/);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test('preserves the project indentation when rewriting groups', () => {
    const directory = mkdtempSync(join(tmpdir(), 'keil-assistant-test-'));
    const projectPath = join(directory, 'demo.uvproj');
    const indentedFixture = `<?xml version="1.0"?>\r\n<Project>\r\n    <Targets>\r\n        <Target>\r\n            <TargetName>ARM</TargetName>\r\n            <Groups>\r\n                <Group>\r\n                    <GroupName>Main</GroupName>\r\n                    <Files/>\r\n                </Group>\r\n            </Groups>\r\n        </Target>\r\n    </Targets>\r\n</Project>`;
    writeFileSync(projectPath, indentedFixture);
    try {
        new UvprojEditor(new File(projectPath)).renameGroup('ARM', 'Main', 'Application');
        const result = readFileSync(projectPath, 'utf8');
        assert.match(result, /\r\n            <Groups>\r\n                <Group>\r\n                    <GroupName>Application<\/GroupName>/);
        assert.doesNotMatch(result, /\n  <Group>/);
        assert.doesNotMatch(result, /<\/Groups>\r?\n\r?\n/);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test('uppercases the drive letter for a path on another drive', () => {
    const editor = new UvprojEditor(new File('D:\\project\\demo.uvproj'));
    assert.equal(editor.toProjectPath('c:\\external\\source.c'), 'C:\\external\\source.c');
});

test('prefixes project-relative file paths with .\\', () => {
    const editor = new UvprojEditor(new File('C:\\project\\demo.uvproj'));
    assert.equal(editor.toProjectPath('C:\\project\\main.c'), '.\\main.c');
});

test('uses a relative parent path for files outside the project directory', () => {
    const editor = new UvprojEditor(new File('C:\\workspace\\MDK-ARM\\demo.uvproj'));
    assert.equal(editor.toProjectPath('C:\\workspace\\Src\\main.c'), '..\\Src\\main.c');
});
