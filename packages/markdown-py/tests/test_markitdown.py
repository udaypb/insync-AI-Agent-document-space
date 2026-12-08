import unittest
import os
from insync_markdown.markitdown_extended import convert_file_with_custom_formatting

class TestMarkItDownExtended(unittest.TestCase):
    def setUp(self):
        self.test_html = "test_custom.html"
        with open(self.test_html, "w") as f:
            f.write('<html><body><p>Hello <span style="color: red; font-size: 14px">World</span> <mark>Highlight</mark></p></body></html>')

    def tearDown(self):
        if os.path.exists(self.test_html):
            os.remove(self.test_html)

    def test_custom_formatting_preservation(self):
        # We need to ensure that color and highlight tags survive the conversion
        markdown = convert_file_with_custom_formatting(self.test_html)
        
        # Check that our custom output is in the result
        self.assertIn('<span style="color: red', markdown)
        self.assertIn('==Highlight==', markdown)
        self.assertIn('Hello', markdown)

if __name__ == "__main__":
    unittest.main()
