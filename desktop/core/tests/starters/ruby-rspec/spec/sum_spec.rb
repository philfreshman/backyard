require "sum"

RSpec.describe "sum" do
  it "adds two numbers" do
    expect(sum(2, 3)).to eq(5)
  end
end
