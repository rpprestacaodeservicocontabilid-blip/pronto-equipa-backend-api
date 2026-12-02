import { open } from 'node:fs/promises';
import { dirname, resolve, posix } from 'node:path';
import { DOMParser, XMLSerializer, type Document, type Element } from '@xmldom/xmldom';
import { strFromU8, strToU8, unzipSync, zipSync, type Unzipped } from 'fflate';
import { z } from 'zod';
import { AppError, ConflictError } from '../../../shared/errors/app.error';
import { irtFields, irtFirstRow, irtLastRow, irtModelFlags, type IrtModel, type IrtRow } from '../domain/irt-export';
import { cents, money } from '../domain/payroll-result';

const spreadsheet = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const relationship = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const column = z.string().regex(/^[A-Z]{1,3}$/);
const columns = z.record(column, z.union([z.string(), z.array(z.string()).min(2)]));
const lookup = z.object({
  sheet: z.string().min(1),
  firstRow: z.number().int().min(1),
  lastRow: z.number().int().max(10000),
  province: column, municipality: column, provinceValue: column.optional(), municipalityValue: column.optional(),
}).strict().refine(range => range.lastRow >= range.firstRow);
const modelSchema = z.object({
  file: z.string().regex(/^[\w.-]+\.xlsx$/i),
  sheet: z.string().min(1),
  columns,
  locations: z.union([z.array(lookup).min(1), z.object({ provinceRange: z.string().min(1), provinceDescription: column }).strict()]),
}).strict();
const manifestSchema = z.object({ DETAILED: modelSchema.optional(), SIMPLIFIED: modelSchema.optional() }).strict();
type ModelSettings = z.infer<typeof modelSchema>;
const textFields = new Set(['name', 'nif', 'inss', 'province', 'municipality', ...Object.values(irtModelFlags).flat()]);
const bundledManifest = resolve(__dirname, '../../../../resources/irt/models.json');
const invalidTemplate = () => new AppError('O modelo A2.1 ou a sua configuração está indisponível ou é incompatível.', 503, 'IRT_TEMPLATE_INVALID');

async function readLimited(path: string, maxSize: number) {
  const handle = await open(path, 'r');
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size > maxSize) throw invalidTemplate();
    const buffer = Buffer.alloc(stats.size);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== stats.size) throw invalidTemplate();
    return buffer;
  } finally {
    await handle.close();
  }
}

function xml(files: Unzipped, path: string): Document {
  if (!Object.prototype.hasOwnProperty.call(files, path)) throw invalidTemplate();
  const value = strFromU8(files[path]);
  if (/<!DOCTYPE/i.test(value)) throw invalidTemplate();
  return new DOMParser({ onError: () => { throw invalidTemplate(); } }).parseFromString(value, 'application/xml');
}

function children(element: Element, name: string): Element[] {
  return Array.from(element.childNodes).flatMap(node =>
    node.nodeType === 1 && (node as Element).localName === name ? [node as Element] : []);
}

function sheets(files: Unzipped, book: Document) {
  const relations = xml(files, 'xl/_rels/workbook.xml.rels');
  const relationships = Array.from(relations.getElementsByTagNameNS('*', 'Relationship'));
  const parts = new Map(relationships.filter(row => row.getAttribute('Type')?.endsWith('/worksheet') &&
    row.getAttribute('TargetMode') !== 'External').map(row => {
      const target = row.getAttribute('Target') ?? '';
      return [row.getAttribute('Id'), posix.normalize(target.startsWith('/') ? target.slice(1) : `xl/${target}`)];
    }));
  const paths = new Map(Array.from(book.getElementsByTagNameNS(spreadsheet, 'sheet')).map(sheet =>
    [sheet.getAttribute('name'), parts.get(sheet.getAttributeNS(relationship, 'id'))]));
  return (name: string) => {
    const path = paths.get(name);
    if (!path?.startsWith('xl/') || !path.endsWith('.xml')) throw invalidTemplate();
    return path;
  };
}

function columnIndex(reference: string) {
  return [...reference.replace(/\d+$/, '')].reduce((value, letter) => (value * 26) + letter.charCodeAt(0) - 64, 0);
}

function expandDimension(doc: Document, cells: Map<string, Element>) {
  const dimension = doc.getElementsByTagNameNS(spreadsheet, 'dimension').item(0);
  if (!dimension) return;
  const [first, last = first] = (dimension.getAttribute('ref') ?? '').split(':');
  if (!/^[A-Z]+\d+$/.test(first) || !/^[A-Z]+\d+$/.test(last)) throw invalidTemplate();
  const row = (address: string) => Number(address.match(/\d+$/)?.[0]);
  let bottom = row(last);
  let right = last.replace(/\d+$/, '');
  for (const address of cells.keys()) {
    if (columnIndex(address) > columnIndex(right)) right = address.replace(/\d+$/, '');
    bottom = Math.max(bottom, row(address));
  }
  dimension.setAttribute('ref', `A1:${right}${bottom}`);
}

function sheetCells(doc: Document) {
  const sheetData = doc.getElementsByTagNameNS(spreadsheet, 'sheetData').item(0);
  if (!sheetData) throw invalidTemplate();
  const rows = new Map<number, Element>();
  const cells = new Map<string, Element>();
  for (const row of children(sheetData, 'row')) {
    const index = Number(row.getAttribute('r'));
    if (!index || rows.has(index)) throw invalidTemplate();
    rows.set(index, row);
    for (const cell of children(row, 'c')) {
      const address = cell.getAttribute('r');
      if (!address || cells.has(address)) throw invalidTemplate();
      cells.set(address, cell);
    }
  }
  function byAddress(address: string) {
    const existing = cells.get(address);
    if (existing) return existing;
    const index = Number(address.match(/\d+$/)?.[0]);
    let row = rows.get(index);
    if (!row) {
      row = doc.createElementNS(spreadsheet, 'row');
      row.setAttribute('r', String(index));
      const next = children(sheetData!, 'row').find(element => Number(element.getAttribute('r')) > index);
      sheetData!.insertBefore(row, next ?? null);
      rows.set(index, row);
    }
    const cell = doc.createElementNS(spreadsheet, 'c');
    cell.setAttribute('r', address);
    const nextCell = children(row, 'c').find(element => columnIndex(element.getAttribute('r') ?? '') > columnIndex(address));
    row.insertBefore(cell, nextCell ?? null);
    cells.set(address, cell);
    return cell;
  }
  return { cells, byAddress };
}

const locationKey = (value: string) => value.normalize('NFD').replace(/\p{Diacritic}/gu, '')
  .trim().replace(/\s+/g, ' ').toUpperCase();
const locationPair = (province: string, municipality: string) => JSON.stringify([locationKey(province), locationKey(municipality)]);
function richText(element: Element) {
  return [...children(element, 't'), ...children(element, 'r').flatMap(run => children(run, 't'))]
    .map(text => text.textContent ?? '').join('');
}

function readLocations(files: Unzipped, book: Document, pathFor: (name: string) => string, settings: ModelSettings) {
  const strings = Object.prototype.hasOwnProperty.call(files, 'xl/sharedStrings.xml')
    ? Array.from(xml(files, 'xl/sharedStrings.xml').getElementsByTagNameNS(spreadsheet, 'si')).map(richText)
    : [];
  const locations = new Map<string, { province: string; municipality: string }>();
  const sheetsByName = new Map<string, Map<string, Element>>();
  const value = (sheet: string, column: string, row: number) => {
    const cells = sheetsByName.get(sheet) ?? sheetCells(xml(files, pathFor(sheet))).cells;
    sheetsByName.set(sheet, cells);
    const cell = cells.get(`${column}${row}`);
    const stored = cell && children(cell, 'v')[0]?.textContent;
    const inline = cell && children(cell, 'is')[0];
    return ((cell?.getAttribute('t') === 's' && stored != null) ? strings[Number(stored)] : inline ? richText(inline) : stored) ?? '';
  };
  const add = (province: string, municipality: string, displayed: { province: string; municipality: string }) => {
    const key = locationPair(province, municipality);
    const repeated = locations.get(key);
    if (![province, municipality, displayed.province, displayed.municipality].every(text => text.trim()) ||
        (repeated && (locationKey(repeated.province) !== locationKey(displayed.province) ||
          locationKey(repeated.municipality) !== locationKey(displayed.municipality)))) throw invalidTemplate();
    locations.set(key, displayed);
  };
  const catalog = settings.locations;
  if (Array.isArray(catalog)) {
    for (const range of catalog) {
      for (let row = range.firstRow; row <= range.lastRow; row += 1) {
        const province = value(range.sheet, range.province, row);
        const municipality = value(range.sheet, range.municipality, row);
        if (!province.trim() && !municipality.trim()) continue;
        add(province, municipality, {
          province: value(range.sheet, range.provinceValue ?? range.province, row),
          municipality: value(range.sheet, range.municipalityValue ?? range.municipality, row),
        });
      }
    }
  } else {
    const names = new Map(Array.from(book.getElementsByTagNameNS(spreadsheet, 'definedName'))
      .filter(node => !node.hasAttribute('localSheetId')).map(node => [node.getAttribute('name'), node.textContent?.trim()]));
    const rangeFor = (name: string) => {
      const match = /^(?:'([^']+)'|([\wÀ-ÿ ]+))!\$([A-Z]{1,3})\$(\d+):\$\3\$(\d+)$/.exec(names.get(name) ?? '');
      if (!match || Number(match[4]) < 1 || Number(match[5]) < Number(match[4]) || Number(match[5]) > 10000)
        throw invalidTemplate();
      return { sheet: match[1] ?? match[2], column: match[3], firstRow: Number(match[4]), lastRow: Number(match[5]) };
    };
    const range = rangeFor(catalog.provinceRange);
    for (let row = range.firstRow; row <= range.lastRow; row += 1) {
      const code = value(range.sheet, range.column, row).trim();
      const province = value(range.sheet, catalog.provinceDescription, row);
      const municipalities = rangeFor(code);
      for (let index = municipalities.firstRow; index <= municipalities.lastRow; index += 1) {
        const municipality = value(municipalities.sheet, municipalities.column, index);
        if (!municipality.trim()) continue;
        const displayed = { province: code, municipality };
        add(province, municipality, displayed);
        add(code, municipality, displayed);
      }
    }
  }
  if (!locations.size) throw invalidTemplate();
  return locations;
}

function validateColumns(settings: ModelSettings, model: IrtModel) {
  const bindings = Object.entries(settings.columns).map(([address, fields]) => [address, [fields].flat()] as const);
  const fields = bindings.flatMap(([, fields]) => fields);
  const required = irtFields[model];
  const allowed: readonly string[] = [...required, ...irtModelFlags[model]];
  if (new Set(fields).size !== fields.length || required.some(field => !fields.includes(field)) ||
      fields.some(field => !allowed.includes(field)) ||
      bindings.some(([address, list]) => columnIndex(address) > 16384 ||
        (list.length > 1 && list.some(field => textFields.has(field)))))
    throw invalidTemplate();
  if (model === 'SIMPLIFIED' && (settings.columns.F !== 'effectiveBase' || settings.columns.G !== 'exemptBenefits' ||
      settings.columns.H !== 'otherTaxable' || settings.columns.I !== 'gross')) throw invalidTemplate();
  return bindings;
}

function updateCell(doc: Document, cell: Element, value: string, asText: boolean) {
  if (children(cell, 'f').length) throw invalidTemplate();
  for (const name of ['v', 'is']) for (const child of children(cell, name)) cell.removeChild(child);
  cell.setAttribute('t', asText ? 'inlineStr' : 'n');
  const node = doc.createElementNS(spreadsheet, asText ? 'is' : 'v');
  if (asText) {
    const text = doc.createElementNS(spreadsheet, 't');
    if (value.trim() !== value) text.setAttributeNS('http://www.w3.org/XML/1998/namespace', 'xml:space', 'preserve');
    text.textContent = value;
    node.appendChild(text);
  } else {
    node.textContent = value;
  }
  cell.insertBefore(node, children(cell, 'extLst')[0] ?? null);
}

export async function renderIrtWorkbook(companyNif: string, month: string, model: IrtModel, rows: IrtRow[],
  mapIngombota: boolean, manifestPath = process.env.PAYROLL_IRT_TEMPLATE_MANIFEST) {
  try {
    const loadManifest = async (file: string) =>
      manifestSchema.parse(JSON.parse((await readLimited(file, 256 * 1024)).toString('utf8')));
    let path = manifestPath || bundledManifest;
    let settings = (await loadManifest(path))[model];
    if (!settings && path !== bundledManifest) {
      path = bundledManifest;
      settings = (await loadManifest(path))[model];
    }
    if (!settings) throw new AppError('O ficheiro A2.1 deste modelo ainda não está configurado.', 503, 'IRT_TEMPLATE_NOT_CONFIGURED');
    const bindings = validateColumns(settings, model);
    let unpacked = 0;
    const files = unzipSync(await readLimited(resolve(dirname(path), settings.file), 16 * 1024 * 1024), {
      filter(file) {
        unpacked += file.originalSize;
        if (unpacked > 64 * 1024 * 1024 || ['__proto__', 'constructor', 'prototype'].includes(file.name)) throw invalidTemplate();
        return true;
      },
    });
    const book = xml(files, 'xl/workbook.xml');
    const pathFor = sheets(files, book);
    const locations = readLocations(files, book, pathFor, settings);
    const target = pathFor(settings.sheet);
    const doc = xml(files, target);
    const { cells, byAddress } = sheetCells(doc);
    const mappedColumns = new Set(bindings.map(([column]) => column));
    for (const [address, cell] of cells) {
      const match = /^([A-Z]+)(\d+)$/.exec(address);
      if (match && mappedColumns.has(match[1]) && Number(match[2]) >= irtFirstRow && Number(match[2]) <= irtLastRow &&
          (children(cell, 'f').length || children(cell, 'is')[0]?.textContent?.trim() || children(cell, 'v')[0]?.textContent?.trim()))
        throw invalidTemplate();
    }
    updateCell(doc, byAddress('A1'), companyNif, true);
    updateCell(doc, byAddress('A2'), month, true);
    rows.forEach((row, index) => {
      const municipality = mapIngombota && ['LUANDA', 'LA'].includes(locationKey(row.province)) &&
          ['INGOMBOTA', 'INGOMBOTAS'].includes(locationKey(row.municipality)) ? 'LUANDA' : row.municipality;
      const location = locations.get(locationPair(row.province, municipality));
      if (!location) throw new ConflictError(`Província ou município fora da lista do modelo A2.1 para o NIF ${row.nif}.`);
      const fields = { ...row, ...location };
      for (const [column, names] of bindings) {
        const isText = textFields.has(names[0]);
        const value = isText ? fields[names[0] as keyof IrtRow] :
          money(names.reduce((sum, name) => sum + cents(fields[name as keyof IrtRow]), 0n));
        if (!isText && cents(value) >= 1_000_000_000_000_000n)
          throw new ConflictError('O montante excede a precisão monetária do Excel.');
        updateCell(doc, byAddress(`${column}${irtFirstRow + index}`), value, isText);
      }
    });
    expandDimension(doc, cells);
    files[target] = strToU8(new XMLSerializer().serializeToString(doc));
    return Buffer.from(zipSync(files));
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw invalidTemplate();
  }
}
