import Foundation
import PDFKit

struct PageEntry: Codable {
    let page: Int
    let text: String
}

guard CommandLine.arguments.count >= 2 else {
    fputs("Usage: pdf_page_finder <pdf_path>\n", stderr)
    exit(2)
}

let pdfPath = CommandLine.arguments[1]
let url = URL(fileURLWithPath: pdfPath)

guard let doc = PDFDocument(url: url) else {
    fputs("Failed to open PDF: \(pdfPath)\n", stderr)
    exit(1)
}

var pages: [PageEntry] = []
pages.reserveCapacity(doc.pageCount)

for idx in 0..<doc.pageCount {
    let text = doc.page(at: idx)?.string ?? ""
    pages.append(PageEntry(page: idx + 1, text: text))
}

let encoder = JSONEncoder()
let data = try encoder.encode(pages)
FileHandle.standardOutput.write(data)
