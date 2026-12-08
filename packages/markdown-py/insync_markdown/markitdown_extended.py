# pyrefly: ignore [missing-import]
from markitdown import MarkItDown
from bs4 import BeautifulSoup
import re

class ExtendedMarkItDown(MarkItDown):
    def _convert_html_to_markdown(self, html_content: str) -> str:
        """
        Custom HTML to Markdown converter that preserves our specific styling hooks.
        We translate HTML formatting into Extended Markdown Attributes (Pandoc/markdown-it style)
        so agents can natively read them without dealing with raw HTML strings.
        """
        soup = BeautifulSoup(html_content, "html.parser")
        
        # Pre-process elements that we want to preserve formatting for
        for el in soup.find_all(True):
            if el.name == "mark":
                text = el.get_text()
                # Use standard extended attribute syntax for marks
                el.replace_with(f"[{text}]{{.mark}}")
                
            elif el.name == "span" and el.has_attr("style"):
                style = el["style"]
                text = el.get_text()
                
                # Extract specific styles we care about
                extracted_styles = []
                
                color_match = re.search(r'color:\s*([^;]+)', style)
                if color_match:
                    extracted_styles.append(f"color: {color_match.group(1).strip()}")
                    
                font_match = re.search(r'font-size:\s*([^;]+)', style)
                if font_match:
                    extracted_styles.append(f"font-size: {font_match.group(1).strip()}")
                    
                if extracted_styles:
                    style_str = "; ".join(extracted_styles)
                    # Use extended markdown attribute syntax: [text]{style="color: red;"}
                    el.replace_with(f"[{text}]{{style=\"{style_str}\"}}")
        
        # Run standard conversion on the modified soup
        # MarkItDown will treat the bracketed attribute strings as plain text, 
        # naturally preserving them without any dangerous HTML escaping/unescaping hacks.
        md = super()._convert_html_to_markdown(str(soup))
        
        return md

def convert_file_with_custom_formatting(file_path: str) -> str:
    md_converter = ExtendedMarkItDown()
    result = md_converter.convert(file_path)
    return result.text_content
