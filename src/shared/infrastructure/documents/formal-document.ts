import { resolve } from 'node:path';
import PDFDocument from 'pdfkit';
import { strToU8, zipSync } from 'fflate';

const fontPath = resolve(__dirname, '../../../../resources/declarations/DejaVuSans.ttf');
const ns = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const relationships = 'http://schemas.openxmlformats.org/package/2006/relationships';
const officeRelationship = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

export interface FormalDocument {
  title: string;
  body: string[];
  sections?: Array<{ heading: string; paragraphs: string[] }>;
  place: string;
  signature: string[];
  signatureLines?: boolean;
}

const signatureLine = '________________________________________';

function xml(value: string) {
  return value.replace(/[&<>]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char]!);
}

function renderWord(content: FormalDocument) {
  const paragraph = (text: string, style = 'Normal') =>
    `<w:p><w:pPr><w:pStyle w:val="${style}"/></w:pPr><w:r>${text.split('\n')
      .map(line => `<w:t xml:space="preserve">${xml(line)}</w:t>`).join('<w:br/>')}</w:r></w:p>`;
  const styles = `<w:styles xmlns:w="${ns}">
    <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/>
      <w:pPr><w:widowControl/><w:spacing w:after="220" w:line="320" w:lineRule="auto"/></w:pPr>
      <w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Arial"/><w:sz w:val="22"/><w:lang w:val="pt-AO"/></w:rPr>
    </w:style>
    <w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/>
      <w:pPr><w:keepNext/><w:spacing w:after="520"/><w:jc w:val="center"/></w:pPr>
      <w:rPr><w:color w:val="000000"/><w:sz w:val="38"/></w:rPr>
    </w:style>
    <w:style w:type="paragraph" w:styleId="DeclarationPlace"><w:name w:val="Local e data"/><w:basedOn w:val="Normal"/>
      <w:pPr><w:keepNext/><w:spacing w:before="240" w:after="560"/></w:pPr>
    </w:style>
    <w:style w:type="paragraph" w:styleId="DeclarationSignature"><w:name w:val="Responsável"/><w:basedOn w:val="Normal"/>
      <w:pPr><w:keepNext/><w:spacing w:after="70"/></w:pPr>
    </w:style>
    <w:style w:type="paragraph" w:styleId="DeclarationRole"><w:name w:val="Cargo"/><w:basedOn w:val="Normal"/>
      <w:pPr><w:spacing w:after="0"/></w:pPr>
    </w:style>
    <w:style w:type="paragraph" w:styleId="FormalMetadata"><w:name w:val="Identificação do documento"/><w:basedOn w:val="Normal"/>
      <w:pPr><w:spacing w:after="80" w:line="280" w:lineRule="auto"/></w:pPr>
    </w:style>
    <w:style w:type="paragraph" w:styleId="FormalParagraph"><w:name w:val="Texto da secção"/><w:basedOn w:val="Normal"/>
      <w:pPr><w:spacing w:after="135" w:line="295" w:lineRule="auto"/></w:pPr>
    </w:style>
    <w:style w:type="paragraph" w:styleId="FormalSection"><w:name w:val="Secção do documento"/><w:basedOn w:val="Normal"/>
      <w:pPr><w:keepNext/><w:spacing w:before="200" w:after="90"/></w:pPr><w:rPr><w:b/></w:rPr>
    </w:style>
    <w:style w:type="paragraph" w:styleId="FormalPlace"><w:name w:val="Data do documento formal"/><w:basedOn w:val="Normal"/>
      <w:pPr><w:keepNext/><w:spacing w:before="120" w:after="180"/></w:pPr>
    </w:style>
    <w:style w:type="paragraph" w:styleId="FormalSignatureLine"><w:name w:val="Linha de assinatura"/><w:basedOn w:val="Normal"/>
      <w:pPr><w:keepNext/><w:spacing w:before="180" w:after="35"/></w:pPr>
    </w:style>
  </w:styles>`;
  const document = `<w:document xmlns:w="${ns}"><w:body>
    ${paragraph(content.title, 'Title')}
    ${content.body.map(text => paragraph(text, content.sections ? 'FormalMetadata' : 'Normal')).join('')}
    ${content.sections?.map(section => paragraph(section.heading, 'FormalSection') +
      section.paragraphs.map(text => paragraph(text, 'FormalParagraph')).join('')).join('') ?? ''}
    ${paragraph(content.place, content.signatureLines ? 'FormalPlace' : 'DeclarationPlace')}
    ${content.signature.map((text, index) => content.signatureLines
      ? paragraph(signatureLine, 'FormalSignatureLine') + paragraph(text, 'DeclarationRole')
      : paragraph(text, index < 2 ? 'DeclarationSignature' : 'DeclarationRole')).join('')}
    <w:sectPr><w:pgSz w:w="11906" w:h="16838"/>
      <w:pgMar w:top="1320" w:right="1320" w:bottom="1320" w:left="1320" w:header="720" w:footer="720" w:gutter="0"/>
    </w:sectPr>
  </w:body></w:document>`;
  const files = {
    '[Content_Types].xml': `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
      <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
    </Types>`,
    '_rels/.rels': `<Relationships xmlns="${relationships}"><Relationship Id="rId1" Type="${officeRelationship}/officeDocument" Target="word/document.xml"/></Relationships>`,
    'word/_rels/document.xml.rels': `<Relationships xmlns="${relationships}"><Relationship Id="rId1" Type="${officeRelationship}/styles" Target="styles.xml"/></Relationships>`,
    'word/document.xml': document,
    'word/styles.xml': styles,
  };
  return Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([name, contents]) =>
    [name, strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>${contents}`)]))));
}

function renderPdf(content: FormalDocument) {
  return new Promise<Buffer>((done, reject) => {
    const pdf = new PDFDocument({ size: 'A4', margin: 66, info: { Title: content.title } });
    const chunks: Buffer[] = [];
    pdf.on('data', (chunk: Buffer) => chunks.push(chunk));
    pdf.on('end', () => done(Buffer.concat(chunks)));
    pdf.on('error', reject);
    pdf.font(fontPath).fontSize(19).text(content.title, { align: 'center' }).moveDown(1.35);
    pdf.fontSize(11);
    for (const text of content.body) pdf.text(text, { lineGap: 4 }).moveDown(content.sections ? 0.32 : 0.8);
    for (const section of content.sections ?? []) {
      if (pdf.y + pdf.heightOfString(section.heading) + 38 > pdf.page.height - pdf.page.margins.bottom) pdf.addPage();
      pdf.fontSize(12).text(section.heading, { lineGap: 3 }).moveDown(0.3).fontSize(11);
      for (const text of section.paragraphs) pdf.text(text, { lineGap: 4 }).moveDown(0.52);
    }
    const tail = [content.place, ...content.signature.flatMap(text => content.signatureLines ? [signatureLine, text] : [text])];
    const height = tail.reduce((total, text) => total + pdf.heightOfString(text, { lineGap: 3 }), 0) + 34 +
      (content.signatureLines ? content.signature.length * 8 : 0);
    if (pdf.y + height > pdf.page.height - pdf.page.margins.bottom) pdf.addPage();
    pdf.moveDown(0.3).text(content.place, { lineGap: 3 }).moveDown(1.8);
    for (const text of content.signature) {
      if (content.signatureLines) pdf.moveDown(0.4).text(signatureLine, { lineGap: 3 });
      pdf.text(text, { lineGap: 3 });
    }
    pdf.end();
  });
}

export async function renderFormalDocument(content: FormalDocument, format: 'DOCX' | 'PDF') {
  return format === 'DOCX' ? renderWord(content) : renderPdf(content);
}
