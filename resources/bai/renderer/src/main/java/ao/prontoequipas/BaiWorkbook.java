package ao.prontoequipas;

import java.io.BufferedReader;
import java.io.EOFException;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.text.Normalizer;
import java.time.LocalDate;
import java.time.format.DateTimeFormatter;
import java.util.Base64;
import java.util.Locale;
import java.util.Objects;

import org.apache.poi.hssf.usermodel.HSSFCell;
import org.apache.poi.hssf.usermodel.HSSFCellStyle;
import org.apache.poi.hssf.usermodel.HSSFRow;
import org.apache.poi.hssf.usermodel.HSSFSheet;
import org.apache.poi.hssf.usermodel.HSSFWorkbook;
import org.apache.poi.ss.usermodel.CellType;
import org.apache.poi.ss.usermodel.DataFormatter;
import org.apache.poi.ss.usermodel.DateUtil;

public final class BaiWorkbook {
    private static final String[] HEADERS = {"IBAN", "Montante", "Nome", "Referência", "Email"};
    private static final DateTimeFormatter DISPLAY_DATE = DateTimeFormatter.ofPattern("dd/MM/uuuu", Locale.ROOT);

    private BaiWorkbook() {}

    public static void main(String[] args) throws Exception {
        if (args.length != 1) throw new IllegalArgumentException("Expected the path to the BAI template");
        try (var source = Files.newInputStream(Path.of(args[0]));
             var workbook = new HSSFWorkbook(source, false);
             var input = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8))) {
            fill(workbook, input);
            workbook.write(System.out);
        }
    }

    static void fill(HSSFWorkbook workbook, BufferedReader input) throws Exception {
        var start = Objects.requireNonNull(workbook.getSheet("Início"), "Missing Início sheet");
        var movements = Objects.requireNonNull(workbook.getSheet("Movimentos"), "Missing Movimentos sheet");
        var nib = readField(input);
        var date = LocalDate.parse(readField(input));
        var reference = readField(input);
        var count = Integer.parseInt(readField(input));
        if (count < 1 || count > 65_535) throw new IllegalArgumentException("Invalid beneficiary count");
        var startRow = start.getRow(3);
        if (startRow == null) startRow = start.createRow(3);
        setText(cell(startRow, 1), "08");
        setText(cell(startRow, 2), nib);
        var dateCell = cell(startRow, 3);
        var dateStyle = dateCell.getCellStyle();
        if (DateUtil.isADateFormat(dateStyle.getDataFormat(), dateStyle.getDataFormatString())) {
            dateCell.setBlank();
            dateCell.setCellValue(date);
        } else {
            setText(dateCell, DISPLAY_DATE.format(date));
        }
        setText(cell(startRow, 4), reference);

        var formatter = new DataFormatter(Locale.ROOT);
        var location = findHeader(movements, formatter);
        var header = movements.getRow(location.row());
        var sample = movements.getRow(location.row() + 1);
        var headerStyles = styleOf(header, location.column());
        var dataStyles = styleOf(sample, location.column());
        var sampleAmount = sample == null ? null : sample.getCell(location.column() + 1);
        var decimalSeparator = sampleAmount != null && sampleAmount.getCellType() == CellType.STRING &&
            sampleAmount.getStringCellValue().trim().matches("[0-9]+\\.[0-9]{1,2}") ? '.' : ',';

        var widths = new int[HEADERS.length];
        var columnStyles = new HSSFCellStyle[HEADERS.length];
        for (int column = 0; column < HEADERS.length; column++) {
            widths[column] = movements.getColumnWidth(location.column() + column);
            columnStyles[column] = movements.getColumnStyle(location.column() + column);
        }
        var headerHeight = header.getHeight();
        var dataHeight = sample == null ? movements.getDefaultRowHeight() : sample.getHeight();
        var headerRowStyle = header.getRowStyle();
        var dataRowStyle = sample == null ? null : sample.getRowStyle();
        for (int index = movements.getNumMergedRegions() - 1; index >= 0; index--) movements.removeMergedRegion(index);
        for (int index = movements.getLastRowNum(); index >= 0; index--) {
            var row = movements.getRow(index);
            if (row != null) movements.removeRow(row);
        }
        for (int column = 0; column < HEADERS.length; column++) {
            movements.setColumnWidth(column, widths[column]);
            movements.setColumnHidden(column, false);
            if (columnStyles[column] != null) movements.setDefaultColumnStyle(column, columnStyles[column]);
        }
        for (int column = HEADERS.length; column < location.column() + HEADERS.length; column++) {
            movements.setColumnWidth(column, movements.getDefaultColumnWidth() * 256);
        }
        writeRow(movements, 0, HEADERS, headerStyles, headerHeight, headerRowStyle);
        for (int row = 1; row <= count; row++) {
            var values = new String[HEADERS.length];
            for (int column = 0; column < values.length; column++) values[column] = readField(input);
            values[1] = values[1].replace('.', decimalSeparator);
            writeRow(movements, row, values, dataStyles, dataHeight, dataRowStyle);
        }
        if (input.readLine() != null) throw new IllegalArgumentException("Unexpected beneficiary data");
    }

    private record Header(int row, int column) {}

    private static Header findHeader(HSSFSheet sheet, DataFormatter formatter) {
        Header match = null;
        for (var row : sheet) {
            for (var first : row) {
                int column = first.getColumnIndex();
                boolean matches = true;
                for (int index = 0; index < HEADERS.length; index++) {
                    if (!key(formatter.formatCellValue(row.getCell(column + index))).equals(key(HEADERS[index]))) {
                        matches = false;
                        break;
                    }
                }
                if (matches) {
                    if (match != null) throw new IllegalArgumentException("Ambiguous Movimentos header");
                    match = new Header(row.getRowNum(), column);
                }
            }
        }
        return Objects.requireNonNull(match, "Unsupported Movimentos header");
    }

    private static String key(String value) {
        return Normalizer.normalize(value, Normalizer.Form.NFD)
            .replaceAll("[^a-zA-Z]", "").toUpperCase(Locale.ROOT);
    }

    private static HSSFCellStyle[] styleOf(HSSFRow row, int offset) {
        var styles = new HSSFCellStyle[HEADERS.length];
        if (row != null) for (int column = 0; column < HEADERS.length; column++) {
            var cell = row.getCell(offset + column);
            if (cell != null) styles[column] = cell.getCellStyle();
        }
        return styles;
    }

    private static void writeRow(HSSFSheet sheet, int index, String[] values, HSSFCellStyle[] styles, short height,
                                 HSSFCellStyle rowStyle) {
        var row = sheet.createRow(index);
        row.setHeight(height);
        if (rowStyle != null) row.setRowStyle(rowStyle);
        for (int column = 0; column < values.length; column++) {
            var cell = row.createCell(column, CellType.STRING);
            if (styles[column] != null) cell.setCellStyle(styles[column]);
            cell.setCellValue(values[column]);
        }
    }

    private static HSSFCell cell(HSSFRow row, int column) {
        var cell = row.getCell(column);
        return cell == null ? row.createCell(column) : cell;
    }

    private static void setText(HSSFCell cell, String value) {
        cell.setBlank();
        cell.setCellValue(value);
    }

    private static String readField(BufferedReader input) throws Exception {
        var line = input.readLine();
        if (line == null) throw new EOFException("Incomplete export data");
        return new String(Base64.getDecoder().decode(line), StandardCharsets.UTF_8);
    }
}
