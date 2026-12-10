// Fixed rules: what the garden does when there is no AI, or the AI fails.
// Pure function: a reading in, a list of proposed actions out (the guard has the last word).

const isNumber = (value) => typeof value === 'number' && Number.isFinite(value);

export function decideByRules(reading, rules) {
  const actions = [];

  if (isNumber(reading.soil_moisture) && reading.soil_moisture < rules.soilMoistureMin) {
    actions.push({
      arm: 'valve',
      action: 'open',
      value: rules.waterSeconds,
      reason: `soil moisture ${reading.soil_moisture}% is below ${rules.soilMoistureMin}%`,
    });
  }

  const hot = isNumber(reading.air_temp) && reading.air_temp > rules.airTempMax;
  const humid = isNumber(reading.air_humidity) && reading.air_humidity > rules.airHumidityMax;
  if (hot || humid) {
    const why = [
      hot && `air temperature ${reading.air_temp} °C is above ${rules.airTempMax} °C`,
      humid && `air humidity ${reading.air_humidity}% is above ${rules.airHumidityMax}%`,
    ].filter(Boolean).join(' and ');
    actions.push({ arm: 'fan', action: 'on', value: rules.fanSeconds, reason: why });
  }

  return actions;
}
