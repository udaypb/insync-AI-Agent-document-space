use yrs::{Doc, Transact};
fn main() {
    let doc = Doc::new();
    let txn = doc.transact_mut_with("websocket");
}
