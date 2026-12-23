require "minitest/autorun"
require "sum"

class TestSum < Minitest::Test
  def test_adds_two_numbers
    assert_equal 5, sum(2, 3)
  end
end
