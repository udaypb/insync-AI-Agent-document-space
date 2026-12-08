import sys
from insync_markdown.markitdown_extended import convert_file_with_custom_formatting

if __name__ == "__main__":
    if len(sys.argv) < 2:
        print("Usage: python cli.py <file_path>")
        sys.exit(1)
        
    file_path = sys.argv[1]
    markdown = convert_file_with_custom_formatting(file_path)
    print(markdown)
