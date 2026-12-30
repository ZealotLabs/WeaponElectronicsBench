module qam16_demapper_interpolated #(
    parameter integer N = 4,
    parameter integer OUT_WIDTH = 4,
    parameter integer IN_WIDTH = 3,
    parameter integer ERROR_THRESHOLD = 0
) (
    input wire signed [(N+(N/2))*IN_WIDTH-1:0] I,
    input wire signed [(N+(N/2))*IN_WIDTH-1:0] Q,
    output reg [N*OUT_WIDTH-1:0] bits,
    output reg error_flag
);
    integer output_symbol;
    integer pair_index;
    integer input_high;
    integer left_index;
    integer interpolated_index;
    integer right_index;
    integer left_average;
    integer error_difference;
    reg signed [IN_WIDTH-1:0] left_i, right_i, left_q, right_q;
    reg signed [IN_WIDTH-1:0] interpolated_i, interpolated_q;
    reg signed [IN_WIDTH:0] average;

    function [1:0] level_bits(input signed [IN_WIDTH-1:0] level);
        begin
            case (level)
                -3: level_bits = 2'b00;
                -1: level_bits = 2'b01;
                1: level_bits = 2'b10;
                default: level_bits = 2'b11;
            endcase
        end
    endfunction

    always @* begin
        pair_index = 0;
        bits = {N*OUT_WIDTH{1'b0}};
        error_flag = 0;
        for (output_symbol = 0; output_symbol < N/2; output_symbol = output_symbol + 1) begin
            pair_index = 3 * output_symbol;
            input_high = (N+(N/2))*IN_WIDTH;
            left_index = input_high - pair_index*IN_WIDTH;
            interpolated_index = left_index - IN_WIDTH;
            right_index = interpolated_index - IN_WIDTH;
            left_i = I[left_index-1 -: IN_WIDTH];
            left_q = Q[left_index-1 -: IN_WIDTH];
            right_i = I[right_index-1 -: IN_WIDTH];
            right_q = Q[right_index-1 -: IN_WIDTH];
            interpolated_i = I[interpolated_index-1 -: IN_WIDTH];
            interpolated_q = Q[interpolated_index-1 -: IN_WIDTH];

            average = left_i + right_i;
            left_average = average / 2;
            error_difference = interpolated_i - left_average;
            if (error_difference < 0) error_difference = -error_difference;
            if (error_difference > ERROR_THRESHOLD) error_flag = 1;

            average = left_q + right_q;
            left_average = average / 2;
            error_difference = interpolated_q - left_average;
            if (error_difference < 0) error_difference = -error_difference;
            if (error_difference > ERROR_THRESHOLD) error_flag = 1;

            bits[(N-2*output_symbol)*OUT_WIDTH-1 -: OUT_WIDTH] =
                {level_bits(left_i), level_bits(left_q)};
            bits[(N-2*output_symbol-1)*OUT_WIDTH-1 -: OUT_WIDTH] =
                {level_bits(right_i), level_bits(right_q)};
        end
    end

endmodule
