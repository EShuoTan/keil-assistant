import { XMLBuilder, XMLParser } from 'fast-xml-parser';
import { parse, relative, resolve } from 'path';
import { File } from '../node_utility/File';

type TargetDom = Record<string, any>;

/** Performs narrowly scoped edits to Keil .uvproj and .uvprojx XML files. */
export class UvprojEditor {
    private static readonly parserOptions = {
        attributeNamePrefix: '@_',
        textNodeName: '#text',
        ignoreAttributes: false,
        ignoreDeclaration: true,
        ignorePiTags: true,
        trimValues: true,
        parseAttributeValue: false,
        parseTagValue: false
    };

    constructor(private readonly projectFile: File) {
        if (!['.uvproj', '.uvprojx'].includes(projectFile.suffix.toLowerCase())) {
            throw new Error('Only .uvproj and .uvprojx files can be edited.');
        }
    }

    getIncludePaths(targetName: string): string[] {
        const target = this.readTarget(targetName);
        const value = this.getIncludePathNode(target) ?? '';
        return String(value).split(';').map(item => item.trim()).filter(Boolean);
    }

    setIncludePaths(targetName: string, paths: string[]): void {
        this.updateTarget(targetName, target => {
            const value = paths.map(item => item.trim()).filter(Boolean).join(';');
            const node = this.findIncludeParent(target);
            node.IncludePath = value;
            return {
                tag: 'IncludePath',
                // Keep this replacement inline; formatting adds a trailing newline to the XML fragment.
                xml: new XMLBuilder({ ...this.builderOptions(), format: false }).build({ IncludePath: value }),
                path: this.getIncludePathTags(target)
            };
        });
    }

    createGroup(targetName: string, groupName: string): void {
        this.updateGroups(targetName, groups => {
            this.assertGroupName(groups, groupName);
            groups.push({ GroupName: groupName });
        });
    }

    renameGroup(targetName: string, oldName: string, newName: string): void {
        this.updateGroups(targetName, groups => {
            this.assertGroupName(groups, newName, oldName);
            this.findGroup(groups, oldName).GroupName = newName;
        });
    }

    deleteGroup(targetName: string, groupName: string): void {
        this.updateGroups(targetName, groups => {
            const index = groups.findIndex(group => String(group.GroupName) === groupName);
            if (index === -1) throw new Error(`Group '${groupName}' was not found.`);
            groups.splice(index, 1);
        });
    }

    addFiles(targetName: string, groupName: string, absolutePaths: string[]): void {
        this.updateGroups(targetName, groups => {
            const group = this.findGroup(groups, groupName);
            const files = this.asArray(group.Files?.File);
            const known = new Set(files.map(file => this.normalizeProjectPath(file.FilePath)));
            for (const absolutePath of absolutePaths) {
                const filePath = this.toProjectPath(absolutePath);
                if (!known.has(this.normalizeProjectPath(filePath))) files.push(this.createFileNode(filePath));
            }
            this.setGroupFiles(group, files);
        });
    }

    removeFile(targetName: string, groupName: string, filePath: string): void {
        this.updateGroups(targetName, groups => {
            const group = this.findGroup(groups, groupName);
            const files = this.asArray(group.Files?.File);
            const index = files.findIndex(file => this.samePath(file.FilePath, filePath));
            if (index === -1) throw new Error(`File '${filePath}' was not found in '${groupName}'.`);
            files.splice(index, 1);
            this.setGroupFiles(group, files);
        });
    }

    moveFile(targetName: string, sourceGroup: string, targetGroup: string, filePath: string): void {
        if (sourceGroup === targetGroup) return;
        this.updateGroups(targetName, groups => {
            const from = this.findGroup(groups, sourceGroup);
            const to = this.findGroup(groups, targetGroup);
            const fromFiles = this.asArray(from.Files?.File);
            const index = fromFiles.findIndex(file => this.samePath(file.FilePath, filePath));
            if (index === -1) throw new Error(`File '${filePath}' was not found in '${sourceGroup}'.`);
            const [file] = fromFiles.splice(index, 1);
            const toFiles = this.asArray(to.Files?.File);
            if (!toFiles.some(item => this.samePath(item.FilePath, file.FilePath))) toFiles.push(file);
            this.setGroupFiles(from, fromFiles);
            this.setGroupFiles(to, toFiles);
        });
    }

    private updateGroups(targetName: string, update: (groups: any[]) => void): void {
        this.updateTarget(targetName, target => {
            const groupsNode = target.Groups && typeof target.Groups === 'object' ? target.Groups : { Group: [] };
            const groups = this.asArray(groupsNode.Group);
            update(groups);
            groups.forEach(group => {
                if (!this.asArray(group.Files?.File).length) delete group.Files;
            });
            groupsNode.Group = groups;
            target.Groups = groupsNode;
            return { tag: 'Groups', xml: new XMLBuilder(this.builderOptions()).build({ Groups: groupsNode }) };
        });
    }

    private readTarget(targetName: string): TargetDom {
        const raw = this.getTargetXml(this.projectFile.read(), targetName).xml;
        return new XMLParser(UvprojEditor.parserOptions).parse(raw).Target;
    }

    private updateTarget(targetName: string, update: (target: TargetDom) => { tag: string, xml: string, path?: string[] }): void {
        const source = this.projectFile.read();
        const targetRange = this.getTargetXml(source, targetName);
        const target = new XMLParser(UvprojEditor.parserOptions).parse(targetRange.xml).Target;
        const replacement = update(target);
        const childRange = replacement.path ? this.findNestedElement(targetRange.xml, replacement.path) : this.findElement(targetRange.xml, replacement.tag);
        if (!childRange) throw new Error(`Target '${targetName}' does not contain <${replacement.tag}>.`);
        const formattedReplacement = this.formatReplacement(replacement.xml, targetRange.xml, childRange.start);
        const content = targetRange.xml.slice(0, childRange.start) + formattedReplacement + targetRange.xml.slice(childRange.end);
        this.projectFile.write(source.slice(0, targetRange.start) + content + source.slice(targetRange.end));
    }

    /** Aligns serialized XML fragments with the indentation and line endings of the project file. */
    private formatReplacement(replacement: string, source: string, start: number): string {
        const lineStart = Math.max(source.lastIndexOf('\n', start - 1) + 1, 0);
        const baseIndent = source.slice(lineStart, start).match(/^[\t ]*$/)?.[0] ?? '';
        const newline = source.includes('\r\n') ? '\r\n' : '\n';
        const indentUnit = this.detectIndentUnit(source);

        const lines = replacement.replace(/\r?\n$/, '').split(/\r?\n/);
        return lines.map((line, index) => {
            if (index === 0 || !line) return line;
            const leadingSpaces = line.match(/^ */)?.[0].length ?? 0;
            return baseIndent + indentUnit.repeat(leadingSpaces / 2) + line.slice(leadingSpaces);
        }).join(newline);
    }

    private detectIndentUnit(xml: string): string {
        const indents = [...xml.matchAll(/(?:^|\r?\n)([\t ]+)</g)].map(match => match[1]);
        if (indents.some(indent => indent.includes('\t'))) return '\t';

        const widths = indents.map(indent => indent.length).filter(Boolean);
        if (!widths.length) return '  ';
        const width = widths.reduce((common, value) => this.greatestCommonDivisor(common, value));
        return ' '.repeat(width || 2);
    }

    private greatestCommonDivisor(left: number, right: number): number {
        while (right) [left, right] = [right, left % right];
        return left;
    }

    private getTargetXml(xml: string, targetName: string): { start: number, end: number, xml: string } {
        let offset = 0;
        while (true) {
            const range = this.findElement(xml, 'Target', offset);
            if (!range) break;
            const targetXml = xml.slice(range.start, range.end);
            const name = targetXml.match(/<TargetName\b[^>]*>([\s\S]*?)<\/TargetName>/)?.[1].trim();
            if (name === targetName) return { ...range, xml: targetXml };
            offset = range.end;
        }
        throw new Error(`Target '${targetName}' was not found.`);
    }

    private findElement(xml: string, tag: string, from = 0): { start: number, end: number } | undefined {
        const token = new RegExp(`<(/?)${tag}\\b[^>]*>`, 'g');
        token.lastIndex = from;
        let depth = 0;
        let start = -1;
        for (let match = token.exec(xml); match; match = token.exec(xml)) {
            const closing = match[1] === '/';
            const selfClosing = match[0].endsWith('/>');
            if (!closing && !selfClosing) {
                if (depth++ === 0) start = match.index;
            } else if (closing && --depth === 0) {
                return { start, end: token.lastIndex };
            } else if (!closing && selfClosing && depth === 0) {
                return { start: match.index, end: token.lastIndex };
            }
        }
        return undefined;
    }

    private findNestedElement(xml: string, tags: string[]): { start: number, end: number } | undefined {
        let scopeStart = 0;
        let scopeEnd = xml.length;
        for (const tag of tags) {
            const found = this.findElement(xml.slice(scopeStart, scopeEnd), tag);
            if (!found) return undefined;
            const previousStart = scopeStart;
            scopeStart = previousStart + found.start;
            scopeEnd = previousStart + found.end;
        }
        return { start: scopeStart, end: scopeEnd };
    }

    private findIncludeParent(target: TargetDom): Record<string, any> {
        const option = target.TargetOption;
        const path = this.getIncludePathTags(target);
        const parent = path[1] === 'TargetArmAds' ? option?.TargetArmAds?.Cads?.VariousControls
            : path[1] === 'Target51' ? option?.Target51?.C51?.VariousControls
                : option?.Target251?.C251?.VariousControls;
        if (!parent || !Object.prototype.hasOwnProperty.call(parent, 'IncludePath')) {
            throw new Error('This target does not have a supported IncludePath setting.');
        }
        return parent;
    }

    private getIncludePathTags(target: TargetDom): string[] {
        const option = target.TargetOption;
        if (option?.TargetArmAds?.Cads?.VariousControls) return ['TargetOption', 'TargetArmAds', 'Cads', 'VariousControls', 'IncludePath'];
        if (option?.Target51?.C51?.VariousControls) return ['TargetOption', 'Target51', 'C51', 'VariousControls', 'IncludePath'];
        if (option?.Target251?.C251?.VariousControls) return ['TargetOption', 'Target251', 'C251', 'VariousControls', 'IncludePath'];
        throw new Error('This target does not have a supported IncludePath setting.');
    }

    private getIncludePathNode(target: TargetDom): unknown {
        return this.findIncludeParent(target).IncludePath;
    }

    private builderOptions() {
        return { ...UvprojEditor.parserOptions, format: true, indentBy: '  ', suppressEmptyNode: false };
    }

    private asArray(value: any): any[] {
        return value === undefined ? [] : (Array.isArray(value) ? value : [value]);
    }

    private findGroup(groups: any[], name: string): any {
        const group = groups.find(item => String(item.GroupName) === name);
        if (!group) throw new Error(`Group '${name}' was not found.`);
        return group;
    }

    private assertGroupName(groups: any[], name: string, ignoredName?: string): void {
        const trimmed = name.trim();
        if (!trimmed) throw new Error('Group name cannot be empty.');
        if (groups.some(group => String(group.GroupName) === trimmed && group.GroupName !== ignoredName)) {
            throw new Error(`Group '${trimmed}' already exists.`);
        }
    }

    /** Returns a project-relative path when possible, otherwise a Keil-compatible absolute path. */
    toProjectPath(absolutePath: string): string {
        const projectDirectory = resolve(this.projectFile.dir);
        const selectedPath = resolve(absolutePath);
        const absoluteKeilPath = this.normalizeWindowsDrive(selectedPath);
        const projectRoot = parse(projectDirectory).root.toLowerCase();
        const selectedRoot = parse(selectedPath).root.toLowerCase();

        // A project file cannot safely refer to another volume with ../ paths.
        if (projectRoot !== selectedRoot) return absoluteKeilPath;

        const projectRelativePath = relative(projectDirectory, selectedPath);
        if (!projectRelativePath) throw new Error('A file path is required.');

        // The directory containing the project file is Keil's path base. Files in
        // parent directories must keep their ../ path; only cross-volume files need
        // an absolute path.
        if (projectRelativePath === '..' || projectRelativePath.startsWith(`..${File.sep}`)) return projectRelativePath;
        return `.\\${projectRelativePath}`;
    }

    private setGroupFiles(group: Record<string, any>, files: any[]): void {
        if (files.length) group.Files = { File: files };
        else delete group.Files;
    }

    private normalizeWindowsDrive(path: string): string {
        return path.replace(/^([a-z]):/, (_match, drive: string) => `${drive.toUpperCase()}:`);
    }

    private samePath(left: unknown, right: string): boolean {
        return this.normalizeProjectPath(left) === this.normalizeProjectPath(right);
    }

    private normalizeProjectPath(path: unknown): string {
        return String(path).replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
    }

    private createFileNode(filePath: string): Record<string, any> {
        const extension = filePath.split('.').pop()?.toLowerCase();
        const fileType = extension === 'c' ? 1 : extension === 's' || extension === 'asm' || extension === 'a51' ? 2 : extension === 'lib' || extension === 'a' ? 4 : 5;
        return { FileName: filePath.split(/[\\/]/).pop(), FileType: fileType, FilePath: filePath };
    }
}
