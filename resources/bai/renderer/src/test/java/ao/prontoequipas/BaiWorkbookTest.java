package ao.prontoequipas;

import static org.junit.jupiter.api.Assertions.*;

import java.io.BufferedReader;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.StringReader;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.stream.Collectors;
import java.util.stream.Stream;
import org.apache.poi.hssf.usermodel.HSSFWorkbook;
import org.apache.poi.ss.usermodel.CellType;
import org.junit.jupiter.api.Test;

class BaiWorkbookTest {
    @Test
    void fillsBiff8AndPreservesCellStyles() throws Exception {
        byte[] bytes;
        short startStyleIndex;
        short headerStyleIndex;
        short amountStyleIndex;
        try (var book = new HSSFWorkbook(); var output = new ByteArrayOutputStream()) {
            var start = book.createSheet("Início");
            var movements = book.createSheet("Movimentos");
            var dateStyle = book.createCellStyle();
            dateStyle.setDataFormat(book.createDataFormat().getFormat("dd/mm/yyyy"));
            start.createRow(3).createCell(3).setCellStyle(dateStyle);
            var headerStyle = book.createCellStyle();
            var font = book.createFont();
            font.setBold(true);
            headerStyle.setFont(font);
            var amountStyle = book.createCellStyle();
            amountStyle.setDataFormat(book.createDataFormat().getFormat("@"));
            startStyleIndex = dateStyle.getIndex();
            headerStyleIndex = headerStyle.getIndex();
            amountStyleIndex = amountStyle.getIndex();
            var header = movements.createRow(1);
            var columns = new String[]{"IBAN", "Montante", "Nome", "Referência", "E-mail"};
            for (int index = 0; index < columns.length; index++) {
                var cell = header.createCell(index + 1);
                cell.setCellStyle(headerStyle);
                cell.setCellValue(columns[index]);
            }
            movements.setColumnWidth(2, 4321);
            var sample = movements.createRow(2);
            sample.createCell(1).setCellValue("example only");
            sample.createCell(2).setCellStyle(amountStyle);
            sample.getCell(2).setCellValue("12,30");
            var fields = Stream.of("004000000000000000001", "2026-10-28", "Outubro", "1",
                "AO06004000000000000000001", "150000.00", "João C.", "Outubro", "")
                .map(value -> Base64.getEncoder().encodeToString(value.getBytes(StandardCharsets.UTF_8)))
                .collect(Collectors.joining("\n", "", "\n"));
            BaiWorkbook.fill(book, new BufferedReader(new StringReader(fields)));
            book.write(output);
            bytes = output.toByteArray();
        }
        try (var exported = new HSSFWorkbook(new ByteArrayInputStream(bytes))) {
            var start = exported.getSheet("Início").getRow(3);
            assertEquals("08", start.getCell(1).getStringCellValue());
            assertEquals("004000000000000000001", start.getCell(2).getStringCellValue());
            assertEquals("2026-10-28", start.getCell(3).getLocalDateTimeCellValue().toLocalDate().toString());
            assertEquals(startStyleIndex, start.getCell(3).getCellStyle().getIndex());
            var movements = exported.getSheet("Movimentos");
            assertEquals("IBAN", movements.getRow(0).getCell(0).getStringCellValue());
            assertEquals("Email", movements.getRow(0).getCell(4).getStringCellValue());
            assertEquals(headerStyleIndex, movements.getRow(0).getCell(0).getCellStyle().getIndex());
            assertEquals(4321, movements.getColumnWidth(1));
            var amount = movements.getRow(1).getCell(1);
            assertEquals(CellType.STRING, amount.getCellType());
            assertEquals("150000,00", amount.getStringCellValue());
            assertEquals(amountStyleIndex, amount.getCellStyle().getIndex());
            assertEquals(2, movements.getPhysicalNumberOfRows());
            assertNull(movements.getRow(1).getCell(5));
        }
    }
}
