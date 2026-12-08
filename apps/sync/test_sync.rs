use yrs::{Doc, Transact, Map, MapPrelim};
fn main() {
    let doc = Doc::new();
    let map = doc.get_or_insert_map("proposals");
    let mut txn = doc.transact_mut();
    map.insert(&mut txn, "prop_1", "my_diff");
    println!("success");
}
