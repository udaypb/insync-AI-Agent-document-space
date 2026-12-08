use pyo3::prelude::*;
use insync_markdown_core::{markdown_to_prosemirror, prosemirror_to_markdown};
use pythonize::{depythonize, pythonize};
use pyo3::types::PyDict;

#[pyfunction]
fn markdown_to_rich_text(py: Python, markdown: &str) -> PyResult<PyObject> {
    let json_value = markdown_to_prosemirror(markdown);
    let py_dict = pythonize(py, &json_value).unwrap();
    Ok(py_dict.into())
}

#[pyfunction]
fn rich_text_to_markdown(_py: Python, dict: &PyAny) -> PyResult<String> {
    let json_value: serde_json::Value = depythonize(dict).unwrap();
    Ok(prosemirror_to_markdown(&json_value))
}

#[pymodule]
fn insync_markdown(_py: Python, m: &PyModule) -> PyResult<()> {
    m.add_function(wrap_pyfunction!(markdown_to_rich_text, m)?)?;
    m.add_function(wrap_pyfunction!(rich_text_to_markdown, m)?)?;
    Ok(())
}
