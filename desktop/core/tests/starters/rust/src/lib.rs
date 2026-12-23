pub fn sum(one: i32, other: i32) -> i32 {
    one + other
}

#[test]
fn adds_two_numbers() {
    assert_eq!(sum(2, 3), 5);
}
