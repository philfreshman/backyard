from packaging.version import Version


def newest(versions):
    return max(versions, key=Version)
