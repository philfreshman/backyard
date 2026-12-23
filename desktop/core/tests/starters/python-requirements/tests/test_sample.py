from sample import newest


def test_finds_the_newest_version():
    assert newest(["1.9", "1.10"]) == "1.10"
