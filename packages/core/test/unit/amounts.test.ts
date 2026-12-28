/** Reading amounts the way people say them, and not reading mileage, sizes or model years as money. */
import { formatValue } from "../../src/negotiation/mandate-view.ts";
import { describe, expect, it } from "vitest";
import { findAmounts } from "../../src/negotiation/reply-check.ts";

describe("Numbers that are not money", () => {
  it.each([
    "अभी तक 8K चली है",
    "8000 किलोमीटर चली है",
    "It has done 35,000 km.",
    "35 हज़ार km चली है",
    "The flat is 1,250 sq ft.",
    "1500 square feet",
    "2022 का model है",
    "It's a 2021 model.",
    "I bought it in 2020.",
    "Bought in March 2021",
    "a 5000 mAh battery",
    "weighs 1200 kg",
    "I'm calling about the TVS Apache RTR 160.",
    "the HP 840 laptop",
  ])("%s", (text) => expect(findAmounts(text)).toEqual([]));
});

describe("Money, however it is said", () => {
  it.each([
    ["₹19,500", [19_500]],
    ["19k", [19_000]],
    ["15 हज़ार दूँगा", [15_000]],
    ["15 हजार", [15_000]],
    ["1.2 लाख", [120_000]],
    ["डेढ़ लाख", [150_000]],
    ["ढाई लाख में दूँगा", [250_000]],
    ["सवा लाख", [125_000]],
    ["साढ़े 15 हज़ार", [15_500]],
    ["पंद्रह हज़ार", [15_000]],
    ["15 hazaar", [15_000]],
    ["dedh lakh", [150_000]],
    ["२०,००० रुपये", [20_000]],
    ["15 ஆயிரம்", [15_000]],
    ["15 వేలు", [15_000]],
    ["15 ಸಾವಿರ", [15_000]],
    ["2 லட்சம்", [200_000]],
    ["2,000", [2_000]],
    ["I can pay 2000", [2_000]],
    ["35,000 km चली है, ₹60,000 चाहिए", [60_000]],
    ["1,50,000", [150_000]],
    ["INR 500", [500]],
    ["Rs 500", [500]],
    ["18,000 चलेगा?", [18_000]],
    ["15,000 महीने का", [15_000]],
    ["₹2,000 per hour", [2_000]],
  ] as Array<[string, number[]]>)("%s", (text, amounts) => expect(findAmounts(text)).toEqual(amounts));
});

describe("Values as they are said", () => {
  it("keeps paise in a per-unit price, and says a share as a percentage", () => {
    expect(formatValue({ type: "money", amount: 22.5, currency: "INR" }, "en-IN")).toBe("₹22.50");
    expect(formatValue({ type: "money", amount: 20_500, currency: "INR" }, "en-IN")).toBe("₹20,500");
    expect(formatValue({ type: "quantity", amount: 0.5, unit: null }, "en-IN")).toBe("50%");
    expect(formatValue({ type: "quantity", amount: 0.5, unit: "tonne" }, "en-IN")).toBe("0.5 tonne");
  });
});

describe("Small amounts, named with their currency", () => {
  it.each([
    ["मैं 22 रुपये किलो तक देख सकता हूँ", [22]],
    ["24 रुपए दे दूँगा", [24]],
    ["22 rupees a kilo", [22]],
    ["40 dollars a seat", [40]],
    ["22 ரூபாய்", [22]],
    ["2 tonnes, 22 pieces", []],
  ] as Array<[string, number[]]>)("%s", (text, amounts) => expect(findAmounts(text)).toEqual(amounts));
});
